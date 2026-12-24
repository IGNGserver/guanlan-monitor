package collector

import (
	"crypto/sha256"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"runtime"
	"strings"
	"testing"
	"time"
)

func isolateDeviceFeedCache(t *testing.T) {
	t.Helper()
	directory := t.TempDir()
	previous := deviceUpdateCacheRoot
	deviceUpdateCacheRoot = func() (string, error) { return directory, nil }
	t.Cleanup(func() { deviceUpdateCacheRoot = previous })
}

type updateRoundTrip func(*http.Request) (*http.Response, error)

func (f updateRoundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestDeviceDownloadBoundsAndRedirects(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("TMPDIR", dir)
	old := updateDownloadTransport
	defer func() { updateDownloadTransport = old }()
	digest := fmt.Sprintf("%x", sha256.Sum256([]byte("abc")))
	for _, body := range []string{"ab", "abcd", "bad"} {
		updateDownloadTransport = updateRoundTrip(func(r *http.Request) (*http.Response, error) {
			return &http.Response{StatusCode: 200, ContentLength: -1, Body: io.NopCloser(strings.NewReader(body)), Header: make(http.Header), Request: r}, nil
		})
		if _, err := downloadUpdate("https://github.com/IGNGserver/guanlan-monitor/releases/download/v1.0.0/package.deb", digest, 3); err == nil {
			t.Fatal("bad download accepted")
		}
		files, _ := os.ReadDir(dir)
		if len(files) != 0 {
			t.Fatal("failed download leaked an open/partial package")
		}
	}
	calls := 0
	updateDownloadTransport = updateRoundTrip(func(r *http.Request) (*http.Response, error) {
		calls++
		return &http.Response{StatusCode: 302, Body: io.NopCloser(strings.NewReader("")), Header: http.Header{"Location": []string{"http://evil.invalid/package.deb"}}, Request: r}, nil
	})
	if _, err := downloadUpdate("https://github.com/IGNGserver/guanlan-monitor/releases/download/v1.0.0/package.deb", digest, 3); err == nil || calls != 1 {
		t.Fatal("unsafe redirect followed")
	}
}

func TestDeviceFeedDirectSelectionAndCooldown(t *testing.T) {
	isolateDeviceFeedCache(t)
	calls := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		w.Header().Set("ETag", `"feed1"`)
		fmt.Fprint(w, `{"schemaVersion":1,"generatedAt":"2026-10-25T12:00:00Z","repository":"IGNGserver/guanlan-monitor","releases":[{"tag_name":"v9.0.0","draft":false,"prerelease":true,"assets":[{"name":"DeviceStateConsole-Linux-Install-v9.0.0.deb","state":"uploaded","size":100,"browser_download_url":"https://github.com/IGNGserver/guanlan-monitor/releases/download/v9.0.0/DeviceStateConsole-Linux-Install-v9.0.0.deb","digest":"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}]}]}`)
	}))
	defer server.Close()
	old := deviceUpdateFeedURL
	deviceUpdateFeedURL = server.URL
	defer func() { deviceUpdateFeedURL = old }()
	preview, err := fetchAgentUpdate("http://unused-hub.invalid", "unused-secret", "1.0.0", "preview")
	if err != nil || preview.CurrentVersion != "1.0.0" || preview.Available != (runtime.GOOS == "linux" && runtime.GOARCH == "amd64") {
		t.Fatalf("direct update: %+v %v", preview, err)
	}
	stable, err := fetchDeviceUpdate("1.0.0", "stable")
	if err != nil || stable.Available {
		t.Fatalf("stable accepted prerelease: %+v %v", stable, err)
	}
	if calls != 1 {
		t.Fatalf("cooldown bypassed: %d", calls)
	}
	state := loadDeviceFeedCache()
	if state.Channel != "stable" || state.NextRequest <= time.Now().Unix() {
		t.Fatal("channel/cooldown not persisted")
	}
}

func TestDeviceFeedRateLimitPersists(t *testing.T) {
	isolateDeviceFeedCache(t)
	calls := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		w.Header().Set("Retry-After", "3600")
		w.WriteHeader(429)
	}))
	defer server.Close()
	old := deviceUpdateFeedURL
	deviceUpdateFeedURL = server.URL
	defer func() { deviceUpdateFeedURL = old }()
	if _, err := fetchDeviceUpdate("1.0.0", "preview"); err == nil {
		t.Fatal("rate limit not reported")
	}
	if _, err := fetchDeviceUpdate("1.0.0", "preview"); err == nil {
		t.Fatal("empty cached feed reported as current")
	}
	if calls != 1 || loadDeviceFeedCache().NextRequest < time.Now().Unix()+3500 {
		t.Fatal("rate limit deadline not respected")
	}
}

func deviceReleaseAssetForTest(tag, name string) deviceReleaseAsset {
	return deviceReleaseAsset{
		Name:   name,
		State:  "uploaded",
		Size:   100,
		URL:    "https://github.com/IGNGserver/guanlan-monitor/releases/download/" + tag + "/" + name,
		Digest: "sha256:" + strings.Repeat("a", 64),
	}
}

func TestDeviceReleaseSelectionIsIndependentOfRunnerPlatform(t *testing.T) {
	preview, draft := true, false
	releases := []deviceRelease{{Tag: "v9.0.0", Prerelease: &preview, Draft: &draft, Assets: []deviceReleaseAsset{
		deviceReleaseAssetForTest("v9.0.0", "DeviceStateConsole-Linux-Install-v9.0.0.deb"),
		deviceReleaseAssetForTest("v9.0.0", "DeviceStateConsole-Windows-Setup-v9.0.0-x64.exe"),
		deviceReleaseAssetForTest("v9.0.0", "DeviceStateConsole-Windows-Setup-v9.0.0-arm64.exe"),
		// Historical un-suffixed Windows names are never selected for new updates.
		deviceReleaseAssetForTest("v9.0.0", "DeviceStateConsole-Windows-Setup-v9.0.0.exe"),
	}}}
	for _, target := range []struct {
		os, arch, assetName string
	}{
		{"linux", "amd64", "DeviceStateConsole-Linux-Install-v9.0.0.deb"},
		{"windows", "amd64", "DeviceStateConsole-Windows-Setup-v9.0.0-x64.exe"},
		{"windows", "arm64", "DeviceStateConsole-Windows-Setup-v9.0.0-arm64.exe"},
		{"linux", "arm64", ""},
		{"windows", "386", ""},
		{"windows", "arm", ""},
		{"darwin", "amd64", ""},
		{"darwin", "arm64", ""},
	} {
		selected := selectDeviceRelease(releases, "1.0.0", "preview", target.os, target.arch)
		if selected.Available != (target.assetName != "") {
			t.Fatalf("wrong platform selection for %+v: %+v", target, selected)
		}
		if target.assetName == "" {
			continue
		}
		if selected.AssetName == nil || *selected.AssetName != target.assetName {
			t.Fatalf("wrong delivery unit for %+v: %+v", target, selected)
		}
		expectedURL := "https://github.com/IGNGserver/guanlan-monitor/releases/download/v9.0.0/" + target.assetName
		if selected.AssetURL == nil || *selected.AssetURL != expectedURL {
			t.Fatalf("wrong delivery URL for %+v: %+v", target, selected)
		}
		if selectDeviceRelease(releases, "1.0.0", "stable", target.os, target.arch).Available {
			t.Fatalf("stable accepted a preview for %+v", target)
		}
		if selectDeviceRelease(releases, "9.0.0", "preview", target.os, target.arch).Available {
			t.Fatalf("same-version reinstall offered for %+v", target)
		}
	}
}

func TestDeviceReleasePlatformNamesPreferTheCurrentTrain(t *testing.T) {
	stable := false
	for _, target := range []struct{ arch, label, opposite string }{
		{"amd64", "x64", "arm64"}, {"arm64", "arm64", "x64"},
	} {
		const tag = "v3.0.193"
		name := "guanlan-windows-setup-" + target.label + "-" + tag + ".exe"
		release := deviceRelease{Tag: tag, Prerelease: &stable, Draft: &stable, Assets: []deviceReleaseAsset{
			deviceReleaseAssetForTest(tag, "guanlan-windows-setup-"+target.opposite+"-"+tag+".exe"),
		}}
		selectSetup := func() bool {
			selected := selectDeviceRelease([]deviceRelease{release}, "3.0.192", "stable", "windows", target.arch)
			return selected.Available
		}
		if selectSetup() {
			t.Fatalf("cross-architecture setup accepted for %s", target.arch)
		}
		release.Assets = append(release.Assets,
			deviceReleaseAssetForTest(tag, "guanlan-windows-setup-"+tag+"-"+target.label+".exe"),
			deviceReleaseAssetForTest(tag, name))
		selected := selectDeviceRelease([]deviceRelease{release}, "3.0.192", "stable", "windows", target.arch)
		if !selected.Available || selected.AssetName == nil || *selected.AssetName != name {
			t.Fatalf("expected current setup %q", name)
		}
	}
}

func TestDeviceReleaseSelectionNeverCrossesArchitecture(t *testing.T) {
	preview, draft := true, false
	releaseWith := func(names ...string) []deviceRelease {
		assets := make([]deviceReleaseAsset, 0, len(names))
		for _, name := range names {
			assets = append(assets, deviceReleaseAssetForTest("v9.0.0", name))
		}
		return []deviceRelease{{Tag: "v9.0.0", Prerelease: &preview, Draft: &draft, Assets: assets}}
	}
	x64Only := releaseWith("DeviceStateConsole-Windows-Setup-v9.0.0-x64.exe")
	arm64Only := releaseWith("DeviceStateConsole-Windows-Setup-v9.0.0-arm64.exe")
	legacyOnly := releaseWith("DeviceStateConsole-Windows-Setup-v9.0.0.exe")

	if selected := selectDeviceRelease(x64Only, "1.0.0", "preview", "windows", "arm64"); selected.Available || selected.AssetName != nil {
		t.Fatalf("arm64 accepted an x64-only feed: %+v", selected)
	}
	if selected := selectDeviceRelease(arm64Only, "1.0.0", "preview", "windows", "amd64"); selected.Available || selected.AssetName != nil {
		t.Fatalf("x64 accepted an arm64-only feed: %+v", selected)
	}
	if selected := selectDeviceRelease(legacyOnly, "1.0.0", "preview", "windows", "amd64"); selected.Available || selected.AssetName != nil {
		t.Fatalf("legacy un-suffixed setup asset was selected for a new update: %+v", selected)
	}
	if selected := selectDeviceRelease(x64Only, "1.0.0", "preview", "windows", "amd64"); !selected.Available || selected.AssetName == nil || *selected.AssetName != "DeviceStateConsole-Windows-Setup-v9.0.0-x64.exe" {
		t.Fatalf("x64-only feed was not delivered exactly to x64: %+v", selected)
	}
	if selected := selectDeviceRelease(arm64Only, "1.0.0", "preview", "windows", "arm64"); !selected.Available || selected.AssetName == nil || *selected.AssetName != "DeviceStateConsole-Windows-Setup-v9.0.0-arm64.exe" {
		t.Fatalf("arm64-only feed was not delivered exactly to arm64: %+v", selected)
	}
}

func TestUpdateSemver(t *testing.T) {
	for _, pair := range [][2]string{{"1.0.0-beta.10", "1.0.0-beta.2"}, {"1.0.0", "1.0.0-rc.9"}, {"1.1.0", "1.0.999"}} {
		if compareReleaseVersions(pair[0], pair[1]) != 1 {
			t.Fatalf("wrong precedence: %v", pair)
		}
	}
	if validReleaseVersion("1.0.0-beta.01") || compareReleaseVersions("1.0.0+one", "1.0.0+two") != 0 {
		t.Fatal("invalid SemVer handling")
	}
}

func TestDeviceFeedRejectsOversizedAndMalformedMetadata(t *testing.T) {
	for _, body := range []string{strings.Repeat(" ", 4*1024*1024+1), `{"schemaVersion":1,"repository":"IGNGserver/guanlan-monitor","generatedAt":"invalid","releases":[]}`} {
		isolateDeviceFeedCache(t)
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, body) }))
		old := deviceUpdateFeedURL
		deviceUpdateFeedURL = server.URL
		_, err := fetchDeviceUpdate("1.0.0", "preview")
		deviceUpdateFeedURL = old
		server.Close()
		if err == nil || loadDeviceFeedCache().Feed != nil {
			t.Fatal("invalid or oversized metadata was retained")
		}
	}
}
