package com.dsc.android.ui.update

import android.content.Intent
import android.net.Uri
import android.provider.Settings
import android.widget.Toast
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Download
import androidx.compose.material.icons.rounded.PhoneAndroid
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.progressBarRangeInfo
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.dsc.android.BuildConfig
import com.dsc.android.ui.oneui.*
import com.dsc.android.update.*
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

private fun localTime(epoch: Long): String =
  DateTimeFormatter.ofPattern("MM-dd HH:mm").withZone(ZoneId.systemDefault()).format(Instant.ofEpochMilli(epoch))

@Composable
fun UpdateSection() {
  val updates = LocalUpdateController.current
  val state by updates.state.collectAsStateWithLifecycle()
  val metrics = OneUiTheme.metrics
  val installed = UpdateChannel.from(BuildConfig.RELEASE_CHANNEL)
  Column(verticalArrangement = Arrangement.spacedBy(metrics.spaceXs)) {
    OneUiGroupHeader(label = "版本与更新")
    OneUiGroup {
      OneUiListItem(
        title = "观澜 v${BuildConfig.RELEASE_VERSION}",
        subtitle = if (state.confirmedVersion != null) "已更新至当前版本 · ${installed.label}" else installed.label,
        leading = { OneUiLeadingIcon(Icons.Rounded.PhoneAndroid, contentDescription = null) }
      )
      OneUiListDivider()
      Column(
        Modifier.padding(horizontal = metrics.rowPadding, vertical = metrics.spaceS),
        verticalArrangement = Arrangement.spacedBy(metrics.spaceS)
      ) {
        OneUiText("更新通道", OneUiTextRole.RowTitle)
        OneUiSegmentedRow(
          options = UpdateChannel.entries.map { it.label },
          selectedIndex = state.channel.ordinal,
          onSelect = { updates.setChannel(UpdateChannel.entries[it]) },
          enabled = !state.busy
        )
        OneUiText(
          when {
            state.busy -> "下载或安装期间无法切换通道"
            state.channel == UpdateChannel.Stable -> "只接收更高版本的稳定发布，不会降级"
            else -> "同时检查稳定版和预发布版，提供最新可安装版本"
          },
          OneUiTextRole.RowSubtitle, color = OneUiTheme.colors.textSecondary
        )
      }
      OneUiListDivider()
      val result = state.result
      OneUiListItem(
        title = if (state.checking) "正在检查更新" else "检查更新",
        subtitle = buildList {
          if (result == null) add("直接检查观澜发布仓库，无需连接中枢")
          result?.checkedAt?.let { add((if (result.fromCache) "缓存于 " else "检查于 ") + localTime(it)) }
          result?.retryAt?.let { add("${localTime(it)} 后重试") }
        }.joinToString(" · "),
        leading = { OneUiLeadingIcon(Icons.Rounded.Refresh, contentDescription = null) },
        enabled = !state.checking && !state.busy,
        onClick = { updates.check(manual = true) }
      )
      if (state.checking) OneUiLinearProgress(0f, indeterminate = true)
      if (result != null) {
        Column(
          Modifier.padding(horizontal = metrics.rowPadding, vertical = metrics.spaceS),
          verticalArrangement = Arrangement.spacedBy(metrics.spaceS)
        ) {
          UpdateDetails(state)
          if (state.info?.available == true) TransferActions(state)
        }
      }
    }
  }
}

@Composable
fun UpdateQuickSheet(onDismiss: () -> Unit) {
  val updates = LocalUpdateController.current
  val state by updates.state.collectAsStateWithLifecycle()
  val info = state.info
  if (info?.available != true) {
    LaunchedEffect(Unit) { onDismiss() }
    return
  }
  OneUiSheet(
    onDismissRequest = onDismiss,
    title = "发现新版本 v${info.latestVersion}",
    subtitle = "当前版本 v${info.currentVersion} · ${UpdateChannel.from(info.currentChannel).label}",
    confirmBar = { TransferActions(state) }
  ) {
    UpdateDetails(state)
    if (!state.busy) {
      OneUiButton(
        "不再提醒此版本", onClick = { updates.dismissNotice(); onDismiss() },
        variant = OneUiButtonVariant.Text, fillWidth = true
      )
    }
  }
}

@Composable
private fun UpdateDetails(state: UpdateUiState) {
  val result = state.result ?: return
  val info = result.info
  if (info.available) {
    OneUiNotice(
      title = "v${info.latestVersion} · ${UpdateChannel.from(info.latestChannel).label}",
      description = buildList {
        info.publishedAt?.let { add("${formatDate(it)} 发布") }
        info.assetSize?.let { add("安装包 ${formatBytes(it.toDouble())}") }
      }.joinToString(" · "), icon = Icons.Rounded.Download
    )
  }
  info.message?.let {
    OneUiText(
      it, OneUiTextRole.RowSubtitle,
      color = if (result.status == CheckState.Failed) OneUiTheme.colors.warningContent else OneUiTheme.colors.textSecondary
    )
  }
  result.warning?.let { OneUiText(it, OneUiTextRole.Caption, color = OneUiTheme.colors.warningContent) }
  result.notes?.let { Notes(it) }
  result.skippedRelease?.let { Notes(it, unavailable = true) }
  val problem = state.problem
  if (problem != null) {
    OneUiNotice(title = problem.description, tone = OneUiNoticeTone.Warning)
    if (problem == UpdateProblem.Space) {
      val context = LocalContext.current
      OneUiButton("管理存储空间", {
        runCatching { context.startActivity(Intent(Settings.ACTION_INTERNAL_STORAGE_SETTINGS)) }
          .onFailure { Toast.makeText(context, "请在系统设置中清理存储空间", Toast.LENGTH_SHORT).show() }
      }, variant = OneUiButtonVariant.Text)
    }
  }
  when (state.transfer) {
    TransferState.Downloading -> {
      val percent = (state.progress * 100).toInt()
      OneUiLinearProgress(
        state.progress,
        modifier = Modifier.semantics { progressBarRangeInfo = ProgressBarRangeInfo(state.progress, 0f..1f) }
      )
      val prefix = if (state.attempt > 1) "第 ${state.attempt} 次尝试 · " else ""
      OneUiText(
        "${prefix}已下载 $percent% · ${formatBytes(state.bytes.toDouble())} / ${formatBytes((info.assetSize ?: 0L).toDouble())}",
        OneUiTextRole.RowSubtitle
      )
    }
    TransferState.Verifying -> {
      OneUiLinearProgress(0f, indeterminate = true)
      OneUiText("正在核对文件完整性、版本和签名", OneUiTextRole.RowSubtitle)
    }
    TransferState.InstallerOpened -> OneUiText("已打开系统安装器，取消后可再次安装", OneUiTextRole.RowSubtitle)
    TransferState.Cancelled -> OneUiText("下载已取消", OneUiTextRole.RowSubtitle)
    TransferState.ReadyToInstall -> if (problem == null) OneUiText("安装包已通过校验", OneUiTextRole.RowSubtitle)
    else -> Unit
  }
}

@Composable
private fun TransferActions(state: UpdateUiState) {
  val updates = LocalUpdateController.current
  when {
    state.installRequest != null || state.transfer == TransferState.AwaitingPermission ->
      OneUiButton("正在准备安装", null, loading = true, fillWidth = true)
    state.downloading ->
      OneUiButton("取消下载", updates::cancelDownload, fillWidth = true, variant = OneUiButtonVariant.Outlined)
    else -> {
      val title = when {
        state.problem?.recheck == true -> "重新检查更新"
        state.problem == UpdateProblem.Permission -> "前往设置"
        state.transfer == TransferState.InstallerOpened -> "再次安装"
        state.transfer == TransferState.ReadyToInstall -> "安装更新"
        state.transfer == TransferState.Failed || state.transfer == TransferState.Cancelled -> "重新下载"
        else -> "下载并安装"
      }
      OneUiButton(title, updates::retry, enabled = !state.checking, fillWidth = true)
    }
  }
}

@Composable
private fun Notes(notes: ReleaseNotes, unavailable: Boolean = false) {
  var expanded by rememberSaveable(notes.tag, unavailable) { mutableStateOf(false) }
  val context = LocalContext.current
  val text = remember(notes.body) { noteText(notes.body) }
  val hasBody = text.isNotBlank()
  OneUiText(
    if (unavailable) "暂不可安装 · ${notes.tag}" else notes.title,
    OneUiTextRole.Subtitle, weight = FontWeight.SemiBold
  )
  if (hasBody) {
    OneUiText(text, OneUiTextRole.BodySecondary, maxLines = if (expanded) Int.MAX_VALUE else 4)
    OneUiButton(
      if (expanded) "收起更新说明" else "展开更新说明", { expanded = !expanded },
      variant = OneUiButtonVariant.Text, size = OneUiButtonSize.Compact
    )
    if (expanded && notes.truncated) OneUiText("篇幅较长，完整说明见发布页", OneUiTextRole.Caption)
  }
  if (expanded || !hasBody) {
    OneUiButton("查看完整发布页", {
      runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(notes.url))) }
        .onFailure { Toast.makeText(context, "无法打开发布页", Toast.LENGTH_SHORT).show() }
    }, variant = OneUiButtonVariant.Outlined, fillWidth = true)
  }
}

/** Render only text, headings and list markers. No HTML engine, images or executable links. */
internal fun noteText(body: String) = buildAnnotatedString {
  body.lineSequence().forEachIndexed { index, raw ->
    if (index != 0) append('\n')
    val line = raw.trim()
    when {
      line.startsWith("#") -> withStyle(SpanStyle(fontWeight = FontWeight.Bold)) {
        append(line.trimStart('#', ' '))
      }
      line.startsWith("- ") || line.startsWith("* ") -> append("• " + line.drop(2))
      else -> append(line)
    }
  }
}
