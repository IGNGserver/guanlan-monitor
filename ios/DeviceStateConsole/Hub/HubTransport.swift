import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

struct HubResponse: Sendable {
    let status: Int
    let data: Data
    let cookie: String?
    let etag: String?
    let retryAfter: Int?
    let mimeType: String?

    func validateJSON() throws {
        guard status == 200, mimeType?.lowercased() == "application/json" else {
            throw HubError.invalidResponse
        }
    }

    var error: HubError {
        switch status {
        case 300...399: .redirect
        case 401: .expired
        case 403: .forbidden
        case 429: .rateLimited(seconds: min(31_536_000, max(1, retryAfter ?? 60)))
        default: .unavailable(status: status)
        }
    }
}

protocol HubTransport: Sendable {
    func send(_ request: URLRequest) async throws -> HubResponse
    func invalidate()
}

/// Decline redirects even on login. A redirected POST can carry the access key
/// outside the confirmed Hub. Default system TLS trust is intentionally intact.
private final class NoRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession, task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
        completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

final class HubNetwork: HubTransport {
    private let network: URLSession
    private static let limit = 8 * 1024 * 1024

    init() {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 15
        configuration.timeoutIntervalForResource = 30
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.urlCache = nil
        configuration.urlCredentialStorage = nil
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.httpCookieAcceptPolicy = .never
        network = URLSession(configuration: configuration, delegate: NoRedirects(), delegateQueue: nil)
    }

    func invalidate() { network.invalidateAndCancel() }

    func send(_ request: URLRequest) async throws -> HubResponse {
        do {
            #if canImport(FoundationNetworking)
            // Swift corelibs lacks URLSession.AsyncBytes. Only used by portable tests.
            let (data, response) = try await network.data(for: request)
            guard data.count <= Self.limit else { throw HubError.tooLarge }
            #else
            let (bytes, response) = try await network.bytes(for: request)
            guard response.expectedContentLength <= Self.limit else {
                bytes.task.cancel()
                throw HubError.tooLarge
            }
            var data = Data()
            // Content-Length alone doesn't bound compressed or chunked replies.
            for try await byte in bytes {
                guard data.count < Self.limit else {
                    bytes.task.cancel()
                    throw HubError.tooLarge
                }
                data.append(byte)
            }
            #endif
            try Task.checkCancellation()
            guard let http = response as? HTTPURLResponse else { throw HubError.invalidResponse }
            guard http.url == request.url else { throw HubError.redirect }
            return HubResponse(
                status: http.statusCode, data: data,
                cookie: http.value(forHTTPHeaderField: "Set-Cookie"),
                etag: http.value(forHTTPHeaderField: "ETag"),
                retryAfter: http.value(forHTTPHeaderField: "Retry-After").flatMap(Int.init),
                mimeType: http.mimeType
            )
        } catch let error as HubError {
            throw error
        } catch is CancellationError {
            throw CancellationError()
        } catch let error as URLError {
            switch error.code {
            case .cancelled: throw CancellationError()
            case .timedOut: throw HubError.timeout
            case .secureConnectionFailed, .serverCertificateUntrusted, .serverCertificateHasBadDate,
                 .serverCertificateHasUnknownRoot, .serverCertificateNotYetValid, .clientCertificateRequired:
                throw HubError.tls
            case .httpTooManyRedirects, .redirectToNonExistentLocation: throw HubError.redirect
            default: throw HubError.offline
            }
        } catch {
            throw HubError.offline
        }
    }
}
