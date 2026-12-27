package com.dsc.android.alerts

import java.time.Instant
import kotlinx.serialization.Serializable
import retrofit2.HttpException
import retrofit2.http.Body
import retrofit2.http.GET
import retrofit2.http.Header
import retrofit2.http.POST
import retrofit2.http.Path
import retrofit2.http.Query

private const val ROOT = "/api/admin/alerts/v1"

@Serializable
class AlertCapabilities(val enabled: Boolean, val csrfToken: String? = null)

@Serializable
data class Incident(
  val incidentId: String,
  val title: String,
  val service: String,
  val environment: String,
  val severity: String,
  val status: String,
  val acknowledged: Boolean,
  val silenced: Boolean,
  val occurrenceCount: Int,
  val lastSeenAt: String,
  val revision: Long,
  val deviceId: String? = null,
  val description: String? = null
)

@Serializable
data class AlertEvent(val id: String, val type: String, val receivedAt: String)

@Serializable
data class AlertPage<T>(val items: List<T>, val nextCursor: String? = null)

@Serializable
data class Silence(val incidentId: String, val endsAt: String, val reason: String)

interface AlertApi {
  @GET("$ROOT/capabilities")
  suspend fun alertCapabilities(): AlertCapabilities

  @GET("$ROOT/incidents")
  suspend fun incidents(
    @Query("status") status: String?,
    @Query("cursor") cursor: String?,
    @Query("limit") limit: Int
  ): AlertPage<Incident>

  @GET("$ROOT/incidents/{id}")
  suspend fun incident(@Path("id") id: String): Incident

  @GET("$ROOT/incidents/{id}/events")
  suspend fun alertEvents(@Path("id") id: String, @Query("cursor") cursor: String?): AlertPage<AlertEvent>

  @POST("$ROOT/incidents/{id}/{action}")
  suspend fun acknowledge(
    @Path("id") id: String, @Path("action") action: String,
    @Header("X-CSRF-Token") csrf: String, @Body body: Map<String, Long>
  )

  @POST("$ROOT/silences")
  suspend fun silence(@Header("X-CSRF-Token") csrf: String, @Body body: Silence)
}

data class AlertCenterState(
  val visible: Boolean = false,
  val activeOnly: Boolean = true,
  val items: List<Incident> = emptyList(),
  val next: String? = null,
  val detail: Incident? = null,
  val timeline: List<AlertEvent> = emptyList(),
  val timelineNext: String? = null,
  val busy: Boolean = false,
  val error: String? = null
)

sealed interface AlertCommand {
  data object Refresh : AlertCommand
  data object LoadMore : AlertCommand
  data object ToggleFilter : AlertCommand
  data class Expand(val id: String) : AlertCommand
  data object MoreEvents : AlertCommand
  data object ToggleAcknowledgment : AlertCommand
  data object SilenceHour : AlertCommand
}

/** Stateless, session-scoped operations. Tokens never enter UI state or the device cache. */
internal class AlertRepository(private val api: AlertApi) {
  suspend fun execute(current: AlertCenterState, command: AlertCommand): AlertCenterState {
    return try {
      when (command) {
        AlertCommand.Refresh, AlertCommand.ToggleFilter, AlertCommand.LoadMore -> page(current, command)
        is AlertCommand.Expand -> {
          if (current.detail?.incidentId == command.id) {
            current.copy(detail = null, timeline = emptyList(), timelineNext = null)
          } else detail(current, command.id)
        }
        AlertCommand.MoreEvents -> {
          val id = checkNotNull(current.detail).incidentId
          val events = api.alertEvents(id, checkNotNull(current.timelineNext))
          current.copy(
            timeline = (current.timeline + events.items).distinctBy { it.id },
            timelineNext = events.nextCursor
          )
        }
        AlertCommand.ToggleAcknowledgment, AlertCommand.SilenceHour -> {
          val incident = checkNotNull(current.detail)
          check(incident.status == "firing" && current.error == null)
          val auth = api.alertCapabilities()
          val token = checkNotNull(auth.csrfToken)
          check(auth.enabled && token.isNotBlank())
          if (command == AlertCommand.SilenceHour) {
            api.silence(token, Silence(incident.incidentId, Instant.now().plusSeconds(3600).toString(), "Mobile • 1h"))
          } else {
            api.acknowledge(
              incident.incidentId, if (incident.acknowledged) "unack" else "ack", token,
              mapOf("expectedRevision" to incident.revision)
            )
          }
          detail(current, incident.incidentId)
        }
      }
    } catch (error: HttpException) {
      // Alert permissions or a CSRF mismatch must not invalidate device monitoring.
      if (error.code() == 403) throw IllegalStateException("alert_permission")
      throw error
    }
  }

  private suspend fun page(current: AlertCenterState, command: AlertCommand): AlertCenterState {
    if (command == AlertCommand.Refresh) {
      val enabled = try {
        api.alertCapabilities().enabled
      } catch (error: HttpException) {
        if (error.code() == 404) false else throw error
      }
      if (!enabled) return AlertCenterState()
    }
    val append = command == AlertCommand.LoadMore
    val activeOnly = if (command == AlertCommand.ToggleFilter) !current.activeOnly else current.activeOnly
    val page = api.incidents(if (activeOnly) "firing" else null, if (append) checkNotNull(current.next) else null, 10)
    val combined = if (append) current.items + page.items else page.items
    val items = combined.groupBy { it.incidentId }.values.map { group -> group.maxBy { it.revision } }
    val state = if (append) current else AlertCenterState()
    return state.copy(visible = true, activeOnly = activeOnly, items = items, next = page.nextCursor)
  }

  private suspend fun detail(current: AlertCenterState, id: String): AlertCenterState {
    val summary = current.items.first { it.incidentId == id }
    val incident = api.incident(id)
    check(incident.incidentId == id && incident.revision >= summary.revision)
    val events = api.alertEvents(id, null)
    return current.copy(
      items = current.items.map { if (it.incidentId == id) incident else it },
      detail = incident,
      timeline = events.items.distinctBy { it.id },
      timelineNext = events.nextCursor
    )
  }
}
