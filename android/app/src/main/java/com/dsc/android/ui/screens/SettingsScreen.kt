package com.dsc.android.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.Storage
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material.icons.rounded.Sync
import androidx.compose.material.icons.rounded.PhoneAndroid
import androidx.compose.material.icons.rounded.Download
import androidx.compose.material.icons.rounded.Key
import androidx.compose.material.icons.rounded.Logout
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Timer
import androidx.compose.material.icons.rounded.Tune
import androidx.compose.runtime.Composable
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.dsc.android.AppState
import com.dsc.android.ui.update.UpdateSection
import com.dsc.android.RemoteDataSource
import com.dsc.android.ui.oneui.OneUiAppearanceSetting
import com.dsc.android.ui.oneui.OneUiIconTone
import com.dsc.android.ui.oneui.OneUiDialog
import com.dsc.android.ui.oneui.OneUiGroup
import com.dsc.android.ui.oneui.OneUiGroupHeader
import com.dsc.android.ui.oneui.OneUiIcon
import com.dsc.android.ui.oneui.OneUiIconButton
import com.dsc.android.ui.oneui.OneUiLeadingIcon
import com.dsc.android.ui.oneui.OneUiLinearProgress
import com.dsc.android.ui.oneui.OneUiListDivider
import com.dsc.android.ui.oneui.OneUiListItem
import com.dsc.android.ui.oneui.OneUiButton
import com.dsc.android.ui.oneui.OneUiButtonSize
import com.dsc.android.ui.oneui.OneUiButtonVariant
import com.dsc.android.ui.oneui.OneUiNotice
import com.dsc.android.ui.oneui.OneUiNoticeTone
import com.dsc.android.ui.oneui.OneUiStatusDot
import com.dsc.android.ui.oneui.OneUiSwitch
import com.dsc.android.ui.oneui.OneUiText
import com.dsc.android.ui.oneui.OneUiTextRole
import com.dsc.android.ui.oneui.OneUiTheme
import com.dsc.android.ui.oneui.OneUiTopBar
import com.dsc.android.ui.oneui.formatBytes
import com.dsc.android.ui.oneui.formatTime
import com.dsc.android.ui.oneui.oneUiContentWidth
import com.dsc.android.ui.oneui.oneUiListContentPadding
import com.dsc.android.ui.oneui.rememberOneUiCollapse
import com.dsc.android.ui.shell.GuanlanActions
import kotlinx.coroutines.launch

/**
 * 设置（构）。
 *
 * 旧版把登出、刷新、编辑、更新提示全部塞在设备列表顶栏，
 * 现在按 One UI 的层级收敛：连接、同步、外观、版本与更新各自成组，
 * 一级导航里多出“设置”目的地；设备列表只留下与列表本身相关的动作。
 * 数据语义没有变化：仍是同一份会话、同一份缓存与同一个更新接口。
 */
@Immutable
data class GuanlanAppearance(
  val setting: OneUiAppearanceSetting,
  val reduceMotion: Boolean,
  val onSetting: (OneUiAppearanceSetting) -> Unit,
  val onReduceMotion: (Boolean) -> Unit
)

@Composable
fun SettingsScreen(
  state: AppState,
  actions: GuanlanActions,
  appearance: GuanlanAppearance,
  embedded: Boolean
) {
  val colors = OneUiTheme.colors
  val metrics = OneUiTheme.metrics
  val window = OneUiTheme.window
  val listState = rememberLazyListState()
  val collapse = rememberOneUiCollapse(listState)
  // 折叠后点紧凑标题回到大标题：滚动动画需要协程作用域（交）
  val topBarScope = rememberCoroutineScope()
  var confirmLogout by remember { mutableStateOf(false) }

  Box(
    modifier = Modifier
      .fillMaxSize()
      .background(colors.canvas)
  ) {
    Column(
      modifier = Modifier.fillMaxSize(),
      // 宽屏上正文按可读行长居中，紧凑态不受影响（适）
      horizontalAlignment = Alignment.CenterHorizontally
    ) {
      // 双栏右栏同样要有标题，只是降级成紧凑高度：没有标题就不知道这一栏是什么（构）
      OneUiTopBar(
        title = "设置",
        subtitle = "中枢连接、同步、外观与更新",
        navigationIcon = if (!state.canBrowse) {
          {
            OneUiIconButton(contentDescription = "返回连接页", onClick = actions.onSystemBack) {
              OneUiIcon(Icons.AutoMirrored.Rounded.ArrowBack, contentDescription = null, tint = colors.textPrimary)
            }
          }
        } else null,
        collapse = collapse,
        onCollapsedTitleClick = { topBarScope.launch { listState.animateScrollToItem(0) } },
        large = !embedded
      )

      LazyColumn(
        state = listState,
        modifier = Modifier
          .weight(1f)
          .fillMaxWidth()
          .oneUiContentWidth(metrics),
        contentPadding = oneUiListContentPadding(),
        verticalArrangement = Arrangement.spacedBy(metrics.groupGap)
      ) {
        if (window.widthDp >= 840.dp && !embedded) {
          item(key = "settings-two-column") {
            Row(
              modifier = Modifier.fillMaxWidth(),
              horizontalArrangement = Arrangement.spacedBy(metrics.cardGap),
              verticalAlignment = Alignment.Top
            ) {
              Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(metrics.groupGap)
              ) {
                HubSection(state = state, onRequestLogout = { confirmLogout = true })
                SyncSection(state = state, actions = actions)
              }
              Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(metrics.groupGap)
              ) {
                AppearanceSection(appearance = appearance)
                UpdateSection()
                HelpSection(state = state, actions = actions)
              }
            }
          }
        } else {
          item(key = "hub") {
            HubSection(state = state, onRequestLogout = { confirmLogout = true })
          }
          item(key = "sync") {
            SyncSection(state = state, actions = actions)
          }
          item(key = "appearance") {
            AppearanceSection(appearance = appearance)
          }
          item(key = "update") {
            UpdateSection()
          }
          item(key = "help") {
            HelpSection(state = state, actions = actions)
          }
        }
      }
    }
  }

  if (confirmLogout) {
    OneUiDialog(
      onDismissRequest = { confirmLogout = false },
      title = "登出并清除配置？",
      description = "登出后会清空本地缓存与中枢配置，需要重新输入中枢地址和访问密钥。",
      confirmLabel = "登出",
      onConfirm = {
        confirmLogout = false
        actions.onLogout()
      },
      dismissLabel = "取消",
      onDismiss = { confirmLogout = false },
      destructive = true
    )
  }
}

@Composable
private fun HubSection(state: AppState, onRequestLogout: () -> Unit) {
  val colors = OneUiTheme.colors
  val metrics = OneUiTheme.metrics
  Column(verticalArrangement = Arrangement.spacedBy(metrics.spaceXs)) {
    OneUiGroupHeader(label = "中枢连接", description = state.serverConfig.baseUrl.ifBlank { "尚未配置中枢" })
    OneUiGroup {
      OneUiListItem(
        title = "会话状态",
        subtitle = sessionSubtitle(state),
        leading = {
          OneUiLeadingIcon(
            icon = Icons.Rounded.Refresh,
            contentDescription = null,
            tone = when {
              state.authenticated -> OneUiIconTone.Online
              state.loading -> OneUiIconTone.Neutral
              else -> OneUiIconTone.Offline
            }
          )
        },
        trailing = {
          OneUiStatusDot(
            color = if (state.authenticated) colors.online else colors.offline,
            description = if (state.authenticated) "已连接" else "未连接"
          )
        }
      )
      OneUiListDivider()
      OneUiListItem(
        title = "访问密钥",
        subtitle = if (state.serverConfig.accessKey.isNotBlank()) "已保存在本机加密存储，不显示明文" else "未设置",
        leading = {
          OneUiLeadingIcon(
            icon = Icons.Rounded.Key,
            contentDescription = null,
            tone = OneUiIconTone.Neutral
          )
        }
      )
      OneUiListDivider()
      OneUiListItem(
        title = "登出并清除配置",
        subtitle = "清空本地缓存与中枢地址，需要重新输入",
        leading = {
          OneUiLeadingIcon(icon = Icons.Rounded.Logout, contentDescription = null, tone = OneUiIconTone.Critical)
        },
        onClick = onRequestLogout,
        trailing = {
          OneUiText(
            text = "登出",
            role = OneUiTextRole.ChartLabel,
            color = colors.criticalContent,
            weight = FontWeight.SemiBold
          )
        }
      )
    }
  }
}

@Composable
private fun SyncSection(state: AppState, actions: GuanlanActions) {
  val colors = OneUiTheme.colors
  val metrics = OneUiTheme.metrics
  Column(verticalArrangement = Arrangement.spacedBy(metrics.spaceXs)) {
    OneUiGroupHeader(label = "同步与缓存")
    OneUiGroup {
      OneUiListItem(
        title = "自动同步",
        subtitle = "仅前台同步；标准约 15 秒，省流至少 30 秒，失败退避最多 120 秒",
        leading = {
          OneUiLeadingIcon(icon = Icons.Rounded.Timer, contentDescription = null, tone = OneUiIconTone.Neutral)
        }
      )
      OneUiListDivider()
      for ((mode, label, desc) in listOf(
        Triple("auto", "自动", "按网络状态在标准与省流间自动切换"),
        Triple("standard", "标准", "约 15 秒刷新，保留完整明细精度"),
        Triple("saver", "省流", "至少 30 秒刷新并启用抽样，降低流量占用")
      )) {
        val selected = state.serverConfig.networkMode == mode
        OneUiListItem(
          title = "网络模式 · $label",
          subtitle = desc,
          selected = selected,
          role = Role.RadioButton,
          onClick = { actions.onSetNetworkMode(mode) },
          leading = {
            OneUiLeadingIcon(
              icon = Icons.Rounded.Tune,
              contentDescription = null,
              tone = if (selected) OneUiIconTone.Accent else OneUiIconTone.Neutral
            )
          },
          trailing = {
            if (selected) {
              OneUiIcon(
                imageVector = Icons.Rounded.Check,
                contentDescription = "已选择",
                size = metrics.iconSize,
                tint = colors.accent
              )
            }
          }
        )
        OneUiListDivider()
      }
      OneUiListItem(
        title = if (state.canBrowse) "立即刷新" else "返回连接页",
        subtitle = if (!state.canBrowse) "重新输入中枢地址与访问密钥" else if (state.refreshing) "正在同步…" else "手动向中枢请求一次最新数据",
        leading = {
          OneUiLeadingIcon(icon = Icons.Rounded.Sync, contentDescription = null, tone = OneUiIconTone.Neutral)
        },
        onClick = { if (!state.canBrowse) actions.onSystemBack() else if (!state.refreshing) actions.onRefresh() },
        trailing = {
          OneUiButton(
            label = if (!state.canBrowse) "连接" else if (state.refreshing) "同步中" else "刷新",
            onClick = if (!state.canBrowse) actions.onSystemBack else if (state.refreshing) null else actions.onRefresh,
            variant = OneUiButtonVariant.Tonal,
            size = OneUiButtonSize.Compact,
            loading = state.refreshing
          )
        }
      )
      OneUiListDivider()
      OneUiListItem(
        title = "离线缓存",
        leading = {
          OneUiLeadingIcon(icon = Icons.Rounded.Storage, contentDescription = null, tone = OneUiIconTone.Neutral)
        },
        subtitle = when (state.dataSource) {
          RemoteDataSource.Cache -> "当前正在展示缓存：${formatTime(state.cacheSavedAt)}"
          RemoteDataSource.Live -> "缓存于 ${formatTime(state.cacheSavedAt)}"
          RemoteDataSource.Empty -> "本机暂无缓存数据"
        }
      )
    }
  }
}

@Composable
private fun AppearanceSection(appearance: GuanlanAppearance) {
  val colors = OneUiTheme.colors
  val metrics = OneUiTheme.metrics
  Column(verticalArrangement = Arrangement.spacedBy(metrics.spaceXs)) {
    OneUiGroupHeader(label = "外观", description = "深浅色、投影层级与动效强度")
    OneUiGroup {
      OneUiAppearanceSetting.entries.forEachIndexed { index, setting ->
        if (index > 0) OneUiListDivider()
        val selected = appearance.setting == setting
        OneUiListItem(
          title = setting.label,
          subtitle = setting.description,
          onClick = { appearance.onSetting(setting) },
          selected = selected,
          role = Role.RadioButton,
          leading = {
            OneUiLeadingIcon(
              icon = setting.icon,
              contentDescription = null,
              tone = if (selected) OneUiIconTone.Accent else OneUiIconTone.Neutral
            )
          },
          trailing = {
            if (selected) {
              OneUiIcon(
                imageVector = Icons.Rounded.Check,
                contentDescription = "已选择",
                size = metrics.iconSize,
                tint = colors.accent
              )
            }
          },
          colors = colors,
          metrics = metrics
        )
      }
      OneUiListDivider()
      OneUiListItem(
        title = "减少动画",
        subtitle = "页面转场、图表描线与状态过渡改为直接切换",
        onClick = { appearance.onReduceMotion(!appearance.reduceMotion) },
        trailing = {
          OneUiSwitch(
            checked = appearance.reduceMotion,
            onCheckedChange = appearance.onReduceMotion,
            label = "减少动画"
          )
        }
      )
    }
  }
}

@Composable
private fun HelpSection(state: AppState, actions: GuanlanActions) {
  val metrics = OneUiTheme.metrics
  Column(verticalArrangement = Arrangement.spacedBy(metrics.spaceXs)) {
    OneUiGroupHeader(label = "使用说明")
    OneUiGroup {
      OneUiListItem(
        title = "编辑记录项",
        subtitle = "在设备行长按，或在设备详情底部进入，可勾选要采集的指标与实例",
        leading = {
          OneUiLeadingIcon(icon = Icons.Rounded.Tune, contentDescription = null, tone = OneUiIconTone.Neutral)
        },
        onClick = {
          state.selectedDeviceId?.let { actions.onOpenDeviceEditor(it) }
        }
      )
      OneUiListDivider()
      OneUiListItem(
        title = "数据来源",
        subtitle = "客户端只读取中枢已有的数据，不会向设备下发任何配置",
        leading = {
          OneUiLeadingIcon(icon = Icons.Rounded.Info, contentDescription = null, tone = OneUiIconTone.Neutral)
        }
      )
    }
  }
}

private fun sessionSubtitle(state: AppState): String = when {
  state.loggingIn -> "正在连接中枢"
  state.needsCredentials -> state.connectionFailure?.message ?: "会话已失效，请重新连接"
  state.dataSource == RemoteDataSource.Cache -> "连接中断，当前使用离线缓存"
  state.connectionFailure != null -> state.connectionFailure.message
  state.authenticated && state.dataSource == RemoteDataSource.Live -> "已连接，正在实时同步"
  state.authenticated -> "已连接"
  state.loading -> "正在恢复会话"
  state.serverConfig.baseUrl.isNotBlank() -> "连接失败，请检查地址、密钥与网络"
  else -> "尚未连接中枢"
}
