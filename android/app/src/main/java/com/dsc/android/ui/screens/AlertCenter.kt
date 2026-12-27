package com.dsc.android.ui.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import com.dsc.android.alerts.AlertCenterState
import com.dsc.android.alerts.AlertCommand
import com.dsc.android.alerts.Incident
import com.dsc.android.ui.oneui.OneUiButton
import com.dsc.android.ui.oneui.OneUiButtonVariant
import com.dsc.android.ui.oneui.OneUiDialog
import com.dsc.android.ui.oneui.OneUiExpandableGroup
import com.dsc.android.ui.oneui.OneUiGroupHeader
import com.dsc.android.ui.oneui.OneUiListItem
import com.dsc.android.ui.oneui.OneUiNotice
import com.dsc.android.ui.oneui.OneUiNoticeTone
import com.dsc.android.ui.oneui.OneUiText
import com.dsc.android.ui.oneui.OneUiTextRole
import com.dsc.android.ui.oneui.OneUiTheme
import com.dsc.android.ui.oneui.relativeTimeLabel

@Composable
internal fun AlertHeader(center: AlertCenterState, send: (AlertCommand) -> Unit) {
  Column {
    OneUiGroupHeader(
      label = "中枢告警",
      description = when {
        center.busy -> "正在同步…"
        center.error != null -> null
        center.items.isEmpty() -> if (center.activeOnly) "没有进行中的告警" else "暂无告警记录"
        center.activeOnly -> "进行中"
        else -> "全部状态"
      },
      action = {
        OneUiButton(
          label = if (center.activeOnly) "查看全部" else "只看进行中",
          variant = OneUiButtonVariant.Text,
          enabled = !center.busy && center.error == null,
          onClick = { send(AlertCommand.ToggleFilter) }
        )
      }
    )
    if (center.error != null) {
      OneUiNotice(title = "告警同步失败", description = center.error, tone = OneUiNoticeTone.Warning)
      OneUiButton("重新加载", { send(AlertCommand.Refresh) }, enabled = !center.busy)
    }
  }
}

@Composable
internal fun AlertRow(incident: Incident, center: AlertCenterState, now: Long, send: (AlertCommand) -> Unit) {
  val severity = when (incident.severity) {
    "info" -> "信息"
    "warning" -> "警告"
    "error" -> "错误"
    "critical" -> "严重"
    "emergency" -> "紧急"
    else -> "未知级别"
  }
  val status = when (incident.status) {
    "firing" -> "进行中"
    "resolved" -> "已恢复"
    "expired" -> "已过期"
    else -> "未知状态"
  }
  val tags = listOfNotNull(
    severity, status, "已确认".takeIf { incident.acknowledged }, "已静默".takeIf { incident.silenced }
  )
  val metrics = OneUiTheme.metrics
  var confirm by remember(incident.incidentId) { mutableStateOf(false) }
  OneUiExpandableGroup(
    title = incident.title,
    subtitle = tags.joinToString(" · ") + "\n" + incident.service + " · " + incident.environment,
    expanded = center.detail?.incidentId == incident.incidentId,
    onToggle = { send(AlertCommand.Expand(incident.incidentId)) }
  ) {
    OneUiText(
      listOfNotNull(
        incident.deviceId, "触发 ${incident.occurrenceCount} 次", relativeTimeLabel(incident.lastSeenAt, now)
      ).joinToString(" · "),
      role = OneUiTextRole.Caption, color = OneUiTheme.colors.textSecondary
    )
    if (!incident.description.isNullOrBlank()) {
      OneUiText(incident.description, maxLines = Int.MAX_VALUE)
    }
    if (incident.status == "firing") {
      val enabled = !center.busy && center.error == null
      Row(horizontalArrangement = Arrangement.spacedBy(metrics.spaceS)) {
        OneUiButton(
          label = if (incident.acknowledged) "取消确认" else "确认告警",
          enabled = enabled,
          onClick = { send(AlertCommand.ToggleAcknowledgment) },
          modifier = Modifier.weight(1f)
        )
        if (!incident.silenced) {
          OneUiButton(
            label = "静默 1 小时",
            variant = OneUiButtonVariant.Tonal,
            enabled = enabled,
            onClick = { confirm = true },
            modifier = Modifier.weight(1f)
          )
        }
      }
      if (confirm) {
        OneUiDialog(
          title = "静默此告警 1 小时？",
          description = "静默期间仍记录告警，但暂停发送通知。",
          confirmLabel = "静默",
          onConfirm = { confirm = false; send(AlertCommand.SilenceHour) },
          onDismissRequest = { confirm = false }
        )
      }
    }
    OneUiText("时间线", role = OneUiTextRole.SectionHeader)
    center.timeline.forEach { event ->
      OneUiListItem(
        title = when (event.type) {
          "fired" -> "触发"
          "repeated" -> "重复触发"
          "updated" -> "已更新"
          "severity_changed" -> "严重程度已变化"
          "heartbeat" -> "心跳"
          "resolved" -> "已恢复"
          "expired" -> "已过期"
          "acknowledged" -> "已确认"
          "unacknowledged" -> "已取消确认"
          "silenced" -> "已静默"
          else -> "其他事件"
        },
        subtitle = relativeTimeLabel(event.receivedAt, now)
      )
    }
    if (center.timelineNext != null) {
      OneUiButton(
        "加载更多事件", { send(AlertCommand.MoreEvents) }, enabled = !center.busy,
        modifier = Modifier.padding(vertical = metrics.spaceXs), variant = OneUiButtonVariant.Text
      )
    }
  }
}
