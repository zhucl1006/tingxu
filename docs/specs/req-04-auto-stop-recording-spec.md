# [TINGXU-REQ-4] 静音自动停止录音 Executable Spec

> <b>上游 User Story</b>：<mention url="https://app.notion.com/p/42c7c56b0c0f8119ace3e87de5dc827a">[TINGXU-REQ-4] 自动停止录音（散会持续静默检测与防误杀归档）</mention>（<code>ApprovalStatus = Approved 已批准</code>）<br /><b>Backlog 任务</b>：<mention url="https://app.notion.com/p/42c7c56b0c0f81e28ed0f7e89f6a895c">[TINGXU-REQ-4] 自动停止录音</mention><br /><b>外部来源 / 仓库</b>：[zhucl1006/tingxu#9](https://github.com/zhucl1006/tingxu/issues/9)（<code>zhucl1006/tingxu</code>，公开 GitHub 仓库，无外部 Jira 源）<br /><b>状态</b>：<code>Approved 已批准</code>（已通过 Orca Item #16 Design Gate）

## 1. 目标与范围红线

- <b>核心目标</b>：为听序（Tingxu）桌面端实现跨平台一致（macOS / Windows）的「持续静音 + 无新有效语音转写」双信号超时自动停止录音能力，通过 <b>60 秒双端防误杀倒计时</b>与<b>复现人声自愈</b>避免误切，并在归零后幂等复用标准 <code>endMeeting</code> 链路完成转写排空、本地录音封盘、纪要生成与历史归档。
- <b>In Scope</b>：
  - 新增纯 TypeScript 静默超时监控模块 <code>src/audio/silenceAutoStopMonitor.ts</code>（高可测、无 DOM 耦合，遵循 Strict TDD）。
  - 在 <code>src/audio/meetingPipelineService.ts</code> 接入双信号源（混合音频 RMS 电平 + 有效 ASR 转写事件）与生命周期联动。
  - 扩展 <code>src/types/meeting.ts</code> 的 <code>MeetingDetectionSettings</code> 与 <code>src/store/useMeetingStore.ts</code> 的 <code>autoStopState</code>、设置持久化兼容及控制动作（<code>keepRecordingFromAutoStop</code> / <code>confirmAutoStopNow</code> / <code>triggerAutoStopEndMeeting</code> / <code>pauseMeeting</code> & <code>resumeMeeting</code> 隔离联动）。
  - 扩展主工作台 <code>src/components/InMeetingWorkbench.tsx</code>（顶部非阻塞 60s 倒计时提示条 + 自动归档温和确认条）、桌面悬浮胶囊 <code>src/components/FloatingPill.tsx</code>（360×42px 倒计时态同步控制）与设置页 <code>src/components/views/SettingsView.tsx</code>（「智能会议感知」新增开关与 <code>5 / 10 / 15 / 30 分钟</code> 四档预设）。
  - 全部新增可见与交互元素 100% 覆盖 <code>AGENTS.md</code> Gate 5 <code>data-testid</code> 规范，并配套 Unit + Component Integration 自动化测试。
- <b>Out of Scope（严格继承上游红线，禁止实现）</b>：
  - ❌ 本期不实现 macOS 14.2+ 专属的 CoreAudio 进程级音频输入释放检测或第三方会议客户端退出检测（留作后续二期增强评估）。
  - ❌ 不接入或依赖任何第三方会议软件（Teams、腾讯会议、Zoom、飞书、钉钉等）的私有 API、窗口标题/无障碍树抓取或侵入式进程注入 Hook。
  - ❌ 不修改现有手动开始、手动暂停/恢复、手动结束会议的核心交互语义，也不对处于手动暂停（<code>PAUSED</code>）状态的会议自动归档收尾。
  - ❌ 本期不支持任意秒数/分钟数自由数字输入，仅提供 <code>5 / 10 / 15 / 30 分钟</code> 四档预设选项。

---

## 2. 交互式原型与状态机可视化预览

### 2.1 双端交互 HTML 原型（主工作台 + 360×42px 悬浮胶囊 + 智能会议感知设置 + UI 五态与 data-testid 检视）

> 支持浅色/深色主题切换、一键高亮全部 <code>data-testid</code>，以及实时模拟 AC-01..AC-06（触发 60s 倒计时、复现人声自愈、快进至 3s 归零、手动暂停隔离、并发归零幂等与录音中实时调档）。

<embed source="notion-file-block://42c7c56b-0c0f-81e1-8ab3-eec3f1aae1c5/84c676cc-89c1-495d-abe9-9e70c3e68d8a?space_id=63e42a1c-6a79-4263-8180-becedec564cd&name=tingxu-req-4-auto-stop-prototype.html" />

### 2.2 自动停止状态机生命周期图（由 <code>/archify</code> 生成并通过 <code>finalize</code> 四道门禁校验）

<embed source="notion-file-block://42c7c56b-0c0f-81f6-8dc6-db0e9cd27756/ed9c1359-556c-4b8c-b11c-633ccbcb6751?space_id=63e42a1c-6a79-4263-8180-becedec564cd&name=tingxu-req-4-auto-stop-lifecycle.html" />

---

## 3. 领域模型、持久化设置与 Store 状态契约

### 3.1 设置类型扩展（<code>src/types/meeting.ts</code>）

严格沿用既有 <code>MeetingDetectionSettings</code> 与 <code>localStorage</code> 键名 <code>tingxu_meeting_detection_settings</code>：

```ts
export type AutoStopSilenceMinutes = 5 | 10 | 15 | 30;

export const AUTO_STOP_SILENCE_OPTIONS: readonly AutoStopSilenceMinutes[] = [5, 10, 15, 30] as const;

export const AUTO_STOP_COUNTDOWN_SECONDS = 60 as const;

export interface MeetingDetectionSettings {
  enabled: boolean;                             // 已有：第三方会议软件启动检测，默认 true
  floatingWidget: boolean;                      // 已有：桌面常驻微型悬浮挂件，默认 true
  autoStopOnSilence: boolean;                   // 新增：静音自动停止录音开关，默认 true（AC-06）
  autoStopSilenceMinutes: AutoStopSilenceMinutes; // 新增：静默超时阈值（分钟），仅 5|10|15|30，默认 5（AC-06）
}

export const DEFAULT_DETECTION_SETTINGS: MeetingDetectionSettings = {
  enabled: true,
  floatingWidget: true,
  autoStopOnSilence: true,
  autoStopSilenceMinutes: 5,
};
```

| 字段名 | 类型 / 枚举 | 必填 | 默认值 | 校验与向后兼容规则 |
| --- | --- | --- | --- | --- |
| <code>autoStopOnSilence</code> | <code>boolean</code> | 是 | <code>true</code> | 读取旧版 <code>localStorage</code> 缺失该字段或非 boolean 时，安全回退为 <code>true</code> |
| <code>autoStopSilenceMinutes</code> | <code>5 \| 10 \| 15 \| 30</code> | 是 | <code>5</code> | 严格白名单校验 <code>AUTO_STOP_SILENCE_OPTIONS.includes(val)</code>；非法/缺失/历史脏值一律回退 <code>5</code>，拒绝自由输入 |

- <b>数据迁移与兼容性说明</b>：无 SQLite Schema 变更；旧版用户本地 <code>tingxu_meeting_detection_settings</code> JSON 仅含 <code>{ enabled, floatingWidget }</code> 时，<code>loadStoredDetectionSettings()</code> 自动补全 <code>autoStopOnSilence: true</code> 与 <code>autoStopSilenceMinutes: 5</code>，零破坏升级。

### 3.2 Store 运行态切片（<code>src/store/useMeetingStore.ts</code>）

听序采用单窗口变形架构（<code>src-tauri/src/main.rs</code> <code>apply_floating_mode</code> + <code>src/App.tsx</code> 单 React 根），主工作台与悬浮胶囊共享同一份 Zustand Store，确保双端倒计时毫秒级同步且零跨窗口 IPC 漂移。

```ts
export type AutoStopPhase = 'idle' | 'monitoring' | 'countdown' | 'stopping';

export interface AutoStopState {
  phase: AutoStopPhase;
  /** 当前累计静默毫秒数（仅 RECORDING + monitoring/countdown 递增；IDLE/PAUSED/ENDED/开关关闭为 0） */
  silenceElapsedMs: number;
  /** 倒计时剩余秒数（仅 countdown 态为 60..1，其余态为 null） */
  countdownRemainingSeconds: number | null;
  /** 倒计时总秒数（固定 60） */
  countdownTotalSeconds: number;
  /** 触发原因（便于可观测性与断言） */
  triggerReason: 'silence_timeout' | null;
  /** 最近一次由自动停止归档完成后的温和提示文案（可手动关闭，新会议开始时自动清空） */
  lastAutoStoppedNotice: string | null;
}

export const INITIAL_AUTO_STOP_STATE: AutoStopState = {
  phase: 'idle',
  silenceElapsedMs: 0,
  countdownRemainingSeconds: null,
  countdownTotalSeconds: AUTO_STOP_COUNTDOWN_SECONDS,
  triggerReason: null,
  lastAutoStoppedNotice: null,
};
```

---

## 4. 核心模块与接口契约（Contract）

### 4.1 静默检测与倒计时纯逻辑引擎：<code>SilenceAutoStopMonitor</code>（<code>src/audio/silenceAutoStopMonitor.ts</code>）

采用纯状态机 + 可注入时钟（<code>nowMs</code> 参数，无硬编码 <code>Date.now()</code>）设计，满足 <code>AGENTS.md</code> Strict TDD 要求，允许单元测试在毫秒内精准推进 5 分钟 / 60 秒边界。

#### 配置与判定常量契约

| 参数 | 类型 | 默认值 | 设计依据（源码取证） |
| --- | --- | --- | --- |
| <code>enabled</code> | <code>boolean</code> | <code>true</code> | 来自 <code>meetingDetectionSettings.autoStopOnSilence</code> |
| <code>silenceThresholdMs</code> | <code>number</code> | <code>300_000</code>（5 分钟） | <code>autoStopSilenceMinutes * 60_000</code> |
| <code>countdownDurationMs</code> | <code>number</code> | <code>60_000</code>（60 秒） | 主人定稿 <code>60 秒</code> 防误杀倒计时 |
| <code>voiceRmsThreshold</code> | <code>number</code> | <code>0.02</code> | 对齐 <code>realAudioCapture.ts</code> <code>calculateRms</code> 输出量纲 <code>[0, 1]</code>（<code>Math.min(1, sqrt(meanSq) * 3)</code>），等效于 <code>SmartVadBuffer</code> 16-bit PCM <code>~218</code> RMS，可靠隔离常规麦克风底噪并覆盖麦克风 + 系统内录双通道 |
| <code>minVoiceHoldMs</code> | <code>number</code> | <code>250</code> | 连续 <code>>= 250ms</code> 超过 <code>voiceRmsThreshold</code> 判定为有效人声，过滤单帧键盘敲击/桌拍等 <code><250ms</code> 瞬态噪声，避免误清零导致永不触发 |

#### 有效语音转写过滤规则（<code>isEffectiveTranscriptText(text: string): boolean</code>）

- 对 <code>text</code> 执行 <code>.trim()</code> 后移除纯标点与空白字符（<code>/[\s\p{P}\p{S}]+/gu</code>）；
- 若剩余有效字符长度 <code>>= 1</code>（包含中英文字符或数字），则判定为<b>有效语音转写</b>（无论是 <code>INTERIM</code> 还是 <code>FINAL</code> 事件），立即清零静默计时并自动解除已激活的 60s 倒计时；
- 空字符串、纯空白或纯标点（如 <code>"..."</code>、<code>""</code>）不重置静默计时。

#### 模块公开方法签名

```ts
export interface SilenceMonitorSnapshot {
  phase: AutoStopPhase;
  silenceElapsedMs: number;
  countdownRemainingSeconds: number | null;
  triggerReason: 'silence_timeout' | null;
}

export interface SilenceAutoStopCallbacks {
  onStateChange: (snapshot: SilenceMonitorSnapshot) => void;
  onCountdownExpired: () => void;
}

export class SilenceAutoStopMonitor {
  constructor(options: SilenceAutoStopMonitorOptions, callbacks: SilenceAutoStopCallbacks);

  /** 启动/重置监控（开始录音或从 PAUSED 恢复 RECORDING 时调用） */
  start(nowMs: number): void;

  /** 停止监控并彻底清零（进入 PAUSED / IDLE / ENDED / 开关关闭时调用） */
  stop(): void;

  /** 喂入实时混合音频归一化 RMS [0..1]（来自 RealAudioCapture.onRmsLevel） */
  reportAudioRms(rms: number, nowMs: number): void;

  /** 喂入 ASR 转写文本（来自 onTranscriptEvent 的 INTERIM / FINAL） */
  reportTranscriptText(text: string, nowMs: number): void;

  /** 周期心跳推进（由 Pipeline 1s 定时器或测试手动驱动，负责触发倒计时与归零回调） */
  tick(nowMs: number): void;

  /** 用户手动点击「继续录音」：退出 countdown 回到 monitoring 并清零 silenceElapsedMs */
  keepRecording(nowMs: number): void;

  /** 实时更新开关或阈值（AC-06）：支持录音中热生效且不发生无倒计时瞬时强切 */
  updateConfig(patch: { enabled?: boolean; silenceThresholdMs?: number }, nowMs: number): void;

  /** 读取当前只读快照 */
  getSnapshot(): SilenceMonitorSnapshot;
}
```

#### <code>updateConfig</code> 录音中热切换规则（AC-06 核心边界）

1. <code>enabled: true -> false</code>：立即停止计时、清除倒计时，<code>phase -> 'idle'</code>，<code>silenceElapsedMs = 0</code>，<code>countdownRemainingSeconds = null</code>。
2. <code>enabled: false -> true</code>（且当前处于 <code>RECORDING</code>）：从 <code>0</code> 开始累计静默，<code>phase -> 'monitoring'</code>。
3. <code>silenceThresholdMs</code> 调小（如 <code>15m -> 5m</code>）：
   - 若当前为 <code>monitoring</code> 且 <code>silenceElapsedMs >= newThresholdMs</code>：<b>严禁直接调用 </b><b><code>onCountdownExpired()</code></b><b> 瞬时强切</b>，而是平滑进入 <code>countdown</code>（<code>countdownRemainingSeconds = 60</code>）给予完整 60 秒防误杀窗口！
   - 若当前为 <code>countdown</code>：维持现有剩余倒计时继续，不中断也不瞬时归零。
4. <code>silenceThresholdMs</code> 调大（如 <code>5m -> 15m</code>）：
   - 若当前为 <code>countdown</code> 且 <code>newThresholdMs > silenceElapsedMs</code>：立即退出倒计时回到 <code>monitoring</code>（保留当前 <code>silenceElapsedMs</code> 继续按新阈值累计），确保不会违背用户延长阈值的预期。

### 4.2 <code>MeetingPipelineService</code> 接入契约（<code>src/audio/meetingPipelineService.ts</code>）

- 在 <code>MeetingPipelineService</code> 中维护单个 <code>silenceMonitor: SilenceAutoStopMonitor</code> 与 <code>1000ms</code> 间隔定时器 <code>silenceTickInterval</code>（仅在 <code>status === 'RECORDING'</code> 时激活，<code>stop()</code> 与 <code>PAUSED</code> 时必须 <code>clearInterval</code> 杜绝定时器泄漏）。
- <b>信号接入点</b>：
  1. <code>RealAudioCapture.onRmsLevel(rms)</code>（约 L412）：在更新 <code>setRmsLevel(rms)</code> 同时调用 <code>this.silenceMonitor.reportAudioRms(rms, performance.now())</code>。
  2. <code>asrOptions.onTranscriptEvent(rawEvent)</code>（约 L153）：经 <code>eventState.accept(rawEvent)</code> 校验通过后，无论 <code>INTERIM</code> 还是 <code>FINAL</code>，均调用 <code>this.silenceMonitor.reportTranscriptText(event.text, performance.now())</code>。
- <b>Store 状态同步</b>：
  - <code>handleStoreState(state)</code> 监听 <code>status</code> 与 <code>meetingDetectionSettings</code> 变化：
    - <code>status === 'RECORDING' && !state.isDrainingAsr</code> → 确保监控运行并同步最新配置；
    - <code>status !== 'RECORDING'</code>（含 <code>PAUSED</code> / <code>IDLE</code> / <code>ENDED</code>）→ 立即调用 <code>silenceMonitor.stop()</code> 并清除定时器；
    - <code>onStateChange</code> 仅在 <code>phase</code> 或 <code>countdownRemainingSeconds</code>（整数秒）发生变化时写入 <code>useMeetingStore.getState().setAutoStopSnapshot(snapshot)</code>，避免高频 RMS 回调触发 React 整树重渲（遵循 <code>AGENTS.md</code> 5.2 性能规范）。
    - <code>onCountdownExpired</code> 调用 <code>void useMeetingStore.getState().triggerAutoStopEndMeeting()</code>。

### 4.3 <code>useMeetingStore</code> Actions 与幂等锁契约（<code>src/store/useMeetingStore.ts</code>）

| Action 签名 | 调用方 | 前置条件 / 幂等保护 | 状态变更与副作用 |
| --- | --- | --- | --- |
| <code>setAutoStopSnapshot(snapshot: SilenceMonitorSnapshot)</code> | <code>MeetingPipelineService</code> | 仅在 <code>status === 'RECORDING'</code> 且 <code>!isDrainingAsr && !isGeneratingSummary</code> 时允许写入非 <code>idle</code> 态 | 更新 <code>autoStopState.{phase, silenceElapsedMs, countdownRemainingSeconds, triggerReason}</code> |
| <code>keepRecordingFromAutoStop()</code> | 主工作台 / 悬浮胶囊「继续录音」按钮 | <code>status === 'RECORDING'</code> | 将 <code>autoStopState</code> 重置为 <code>{ phase: enabled ? 'monitoring' : 'idle', silenceElapsedMs: 0, countdownRemainingSeconds: null, triggerReason: null }</code>，并调用 <code>getMeetingPipelineService().resetSilenceAutoStop()</code> |
| <code>confirmAutoStopNow(): Promise<void></code> | 主工作台 / 悬浮胶囊「立即结束」按钮 | 复用 <code>endMeeting</code> 幂等守卫 | 立即停止监控、置 <code>phase = 'stopping', countdownRemainingSeconds = null</code>，调用 <code>await get().endMeeting()</code> |
| <code>triggerAutoStopEndMeeting(): Promise<void></code> | <code>SilenceAutoStopMonitor.onCountdownExpired</code> | 严格守卫：<code>if (status !== 'RECORDING' \|\| isGeneratingSummary \|\| isDrainingAsr \|\| autoStopState.phase !== 'countdown') return;</code> | 立即置 <code>phase = 'stopping', countdownRemainingSeconds = null</code>，调用 <code>await get().endMeeting()</code>；归档成功后写入 <code>lastAutoStoppedNotice = '检测到会议持续静默，已自动停止录音并完成归档'</code> |
| <code>dismissAutoStoppedNotice()</code> | 归档提示条「知道了」按钮 | 无 | 清空 <code>autoStopState.lastAutoStoppedNotice = null</code> |
| <code>pauseMeeting()</code>（既有增强） | 手动暂停按钮 | 沿用既有守卫 | 同步重置 <code>autoStopState</code> 为 <code>idle</code>（清零时长与倒计时），满足 AC-05 |
| <code>resumeMeeting()</code>（既有增强） | 手动恢复按钮 | 沿用既有守卫 | 回到 <code>RECORDING</code>，由 Pipeline 从 <code>0</code> 重新启动监控，满足 AC-05 |
| <code>startMeeting()</code>（既有增强） | 开始新会议 | 沿用既有逻辑 | 清空上一场的 <code>lastAutoStoppedNotice</code> 并初始化 <code>autoStopState</code> |
| <code>updateMeetingDetectionSettings(patch)</code>（既有增强） | <code>SettingsView</code> | 对 <code>autoStopSilenceMinutes</code> 做四档白名单校验 | 持久化至 <code>localStorage</code>，更新 Store，同步驱动 <code>MeetingPipelineService.syncAutoStopConfig()</code>；若 <code>autoStopOnSilence === false</code> 立即清除 <code>autoStopState</code> 倒计时 |

- <b>并发幂等红线（AC-04）</b>：
  - <code>endMeeting()</code> 首行已有同步锁 <code>if (get().isGeneratingSummary || get().isDrainingAsr || get().status === 'ENDED') return;</code> 并在首句同步 <code>set({ isGeneratingSummary: true, status: 'PAUSED', isDrainingAsr: Boolean(drain) })</code>（无 <code>await</code> 间隙）。
  - 无论「倒计时归零自动调用」与「用户点击主工作台结束会议 / 悬浮胶囊立即结束」谁先到达微任务队列，后者必被同步守卫拦截，确保 <code>asrSessionDrain</code>、<code>finishLocalRecording</code>、LLM 纪要生成与 <code>historyMeetings</code> 写入均<b>严格至多执行 1 次</b>。

---

## 5. 状态流转表与双端 UI 五态矩阵

### 5.1 合法状态迁移表

| 当前组合态（<code>meetingStatus</code> / <code>autoStop.phase</code>） | 触发事件 | 目标组合态 | 前置条件 / 副作用 |
| --- | --- | --- | --- |
| <code>IDLE</code> / <code>idle</code> | <code>startMeeting()</code>（<code>autoStopOnSilence=true</code>） | <code>RECORDING</code> / <code>monitoring</code> | 清空上次归档提示，<code>silenceElapsedMs = 0</code> |
| <code>IDLE</code> / <code>idle</code> | <code>startMeeting()</code>（<code>autoStopOnSilence=false</code>） | <code>RECORDING</code> / <code>idle</code> | 不启动静默监控 |
| <code>RECORDING</code> / <code>monitoring</code> | 有效人声（<code>RMS >= 0.02</code> 持续 <code>>= 250ms</code>）或有效 ASR 转写 | <code>RECORDING</code> / <code>monitoring</code> | <code>silenceElapsedMs</code> 立即清零重计 |
| <code>RECORDING</code> / <code>monitoring</code> | 连续静默且无新有效转写达 <code>autoStopSilenceMinutes</code> | <code>RECORDING</code> / <code>countdown</code> | <code>countdownRemainingSeconds = 60</code>；录音采集不中断；工作台与悬浮胶囊同步亮起提醒 |
| <code>RECORDING</code> / <code>countdown</code> | 点击「继续录音」 | <code>RECORDING</code> / <code>monitoring</code> | 关闭提示，清零 <code>silenceElapsedMs = 0</code> |
| <code>RECORDING</code> / <code>countdown</code> | 复现有效人声或产出新有效转写（AC-03） | <code>RECORDING</code> / <code>monitoring</code> | 自动隐藏倒计时，清零静默计时，无缝续录且音频与转写零丢失 |
| <code>RECORDING</code> / <code>countdown</code> | 点击「立即结束」或倒计时归零（<code>0s</code>） | <code>PAUSED(draining)</code> / <code>stopping</code> → <code>ENDED</code> / <code>idle</code> | 幂等调用 <code>endMeeting()</code> 排空、封盘、生成纪要并归档 |
| <code>RECORDING</code> / <code>monitoring \| countdown</code> | 手动点击暂停 <code>pauseMeeting()</code>（AC-05） | <code>PAUSED</code> / <code>idle</code> | 立即清除倒计时与静默计时；暂停态停留任意时长不触发 |
| <code>PAUSED</code> / <code>idle</code> | 手动恢复 <code>resumeMeeting()</code>（<code>autoStopOnSilence=true</code>） | <code>RECORDING</code> / <code>monitoring</code> | 从 <code>0</code> 重新累计静默时长 |
| <code>RECORDING</code> / <code>monitoring \| countdown</code> | 设置页关闭 <code>autoStopOnSilence</code>（AC-06） | <code>RECORDING</code> / <code>idle</code> | 立即停表并隐藏倒计时，不中断录音 |
| <code>RECORDING</code> / <code>monitoring</code> | 设置页调小阈值且 <code>silenceElapsedMs >= newThresholdMs</code> | <code>RECORDING</code> / <code>countdown</code> | 平滑进入 60s 倒计时，不无预警瞬时强切 |
| <code>RECORDING</code> / <code>countdown</code> | 设置页调大阈值且 <code>newThresholdMs > silenceElapsedMs</code> | <code>RECORDING</code> / <code>monitoring</code> | 取消当前倒计时并按新阈值继续累计 |

### 5.2 视觉与布局约束（严格遵循 <code>UIUX-DESIGN-SPEC.md</code>）

1. <b>主工作台倒计时提示条（</b><b><code>InMeetingWorkbench.tsx</code></b><b>）</b>：
   - 位置：紧贴 <code><header></code> 下方（与 <code>asrDrainWarning</code> 同区域），高度 <code>~48px</code>，非阻塞式内联展开，不遮挡 54%/46% 洞察与逐字稿内容。
   - 令牌：背景 <code>--status-warning-bg</code>，底边框 <code>1px solid --status-warning-border</code>，主文 <code>--status-warning</code>，底部附 <code>2px</code> 平滑递减进度细线；剩余秒数强制 <code>font-variant-numeric: tabular-nums</code>。
   - 操作：右侧并排「继续录音」（主蓝按钮 <code>--brand-blue</code>）与「立即结束」（危险描边按钮 <code>--status-danger</code>）。
2. <b>桌面悬浮胶囊倒计时态（</b><b><code>FloatingPill.tsx</code></b><b>）</b>：
   - 物理尺寸红线：严格适配 <code>src-tauri/src/main.rs</code> <code>apply_floating_mode</code> 锁定的 <code>360px × 44px</code> 窗体（胶囊本体 <code>h-[42px]</code>、<code>rounded-full</code>）。
   - 水平像素预算：左侧 <code>px-2.5</code> + 拖拽把手 <code>⠿</code> + 琥珀呼吸点 + <code>静音 · {N}s后结束</code>（<code>tabular-nums</code>，<code>11px</code>）；右侧 <code>data-no-drag</code> 区域放置「继续录音」（主蓝胶囊按钮）+「立即结束」（淡红警示胶囊按钮）+「⤢」展开图标按钮，总宽 <code><= 356px</code>，零折行零截断，且完整保留非按钮区窗口拖拽。
   - 优先级：在 <code>status === 'RECORDING' && autoStopState.phase === 'countdown'</code> 时优先渲染倒计时胶囊（覆盖常规录音摘要态）。
3. <b>设置页「智能会议感知」（</b><b><code>SettingsView.tsx</code></b><b>）</b>：
   - 在 <code>settings-page-section-detection</code> 现有 2 个开关卡片下方新增第 3 张卡片「静音自动停止录音」。
   - 包含：总开关 Checkbox（默认勾选）+ 分段按钮组「静默超时时长：<code>5 分钟</code> / <code>10 分钟</code> / <code>15 分钟</code> / <code>30 分钟</code>」（默认高亮 <code>5 分钟</code>，严禁提供数字输入框）。
   - 开关关闭时：分段按钮组全部置 <code>disabled</code> 且视觉降透明度（<code>opacity-50</code>），辅助文案切换为「开启静音自动停止录音后可调整阈值」。

### 5.3 UI 五态覆盖矩阵

| UI 状态 | 主工作台（InMeetingWorkbench） | 悬浮胶囊（FloatingPill 360×42px） | 智能会议感知设置（SettingsView） |
| --- | --- | --- | --- |
| <b>Loading</b> | 归零或点击「立即结束」后倒计时条收起；顶部「结束会议」按钮进入 <code>提炼总结中...</code> 且 <code>disabled</code> | 切换为「正在排空转写并生成纪要...」并隐藏继续/结束按钮，保留「展开」入口 | 设置持久化为同步 <code>localStorage</code> 写入，无阻塞加载态 |
| <b>Empty</b> | 无转写静默会议达阈值归零后，跳过 LLM 纪要生成，正常封盘音频并归档历史记录，显示温和已自动停止提示 | 归档后切换为待机/已结束提示态 | 初次启动无历史配置时，自动回退默认开启 + <code>5 分钟</code> |
| <b>Normal</b> | 监控中零打扰；达阈值展示琥珀色 60s 非阻塞倒计时条，秒数 <code>tabular-nums</code> 同步跳动 | 监控中保持原样；达阈值切换琥珀色 360×42px 倒计时胶囊，秒数与工作台完全一致 | 展示总开关（默认开）与四档分段按钮（默认 5 分钟），点击即时高亮并生效 |
| <b>Error</b> | <code>asrSessionDrain</code> 超时/失败时沿用既有 <code>asrDrainWarning</code> 提示且不阻塞封盘归档；音频设备断开沿用既有切回默认设备逻辑 | 排空告警在展开主工作台后可见，胶囊不崩溃不卡死 | <code>localStorage</code> 异常时捕获警告，内存配置仍即时生效 |
| <b>No-Permission / Disabled</b> | 麦克风权限拒绝未能进入 <code>RECORDING</code> 或手动 <code>PAUSED</code> 态或关闭开关时，绝不展示倒计时条且不累计静默 | 开关关闭或 <code>PAUSED</code> 态保持常规态，不显示倒计时控件 | 总开关关闭时，四档阈值按钮组全部置灰禁用（<code>disabled</code>），不可交互 |

---

## 6. 前端 QA <code>data-testid</code> 规范映射（Gate 5 强约束）

严格遵循 <code>AGENTS.md</code> 第 4 节 <code><page>-<section>-<element-type>-<semantic-purpose>[-<item-id>]</code> 格式：

| 归属视图 | UI 元素 | 规范 <code>data-testid</code> |
| --- | --- | --- |
| <code>InMeetingWorkbench</code> | 60s 自动停止倒计时提示条容器 | <code>workbench-page-auto-stop-banner-countdown</code> |
| <code>InMeetingWorkbench</code> | 倒计时剩余秒数文本（<code>tabular-nums</code>） | <code>workbench-page-auto-stop-text-remaining</code> |
| <code>InMeetingWorkbench</code> | 「继续录音」按钮 | <code>workbench-page-auto-stop-btn-keep-recording</code> |
| <code>InMeetingWorkbench</code> | 「立即结束」按钮 | <code>workbench-page-auto-stop-btn-stop-now</code> |
| <code>InMeetingWorkbench</code> / 归档页 | 自动停止归档完成温和提示条 | <code>workbench-page-auto-stop-banner-archived</code> |
| <code>InMeetingWorkbench</code> / 归档页 | 关闭自动停止归档提示按钮 | <code>workbench-page-auto-stop-btn-dismiss-archived</code> |
| <code>FloatingPill</code> | 悬浮胶囊倒计时剩余秒数文本 | <code>floating-pill-auto-stop-text-remaining</code> |
| <code>FloatingPill</code> | 悬浮胶囊「继续录音」按钮 | <code>floating-pill-auto-stop-btn-keep-recording</code> |
| <code>FloatingPill</code> | 悬浮胶囊「立即结束」按钮 | <code>floating-pill-auto-stop-btn-stop-now</code> |
| <code>SettingsView</code> | 静音自动停止录音配置卡片容器 | <code>settings-page-detection-card-auto-stop</code> |
| <code>SettingsView</code> | 「静音自动停止录音」总开关 Checkbox | <code>settings-page-detection-checkbox-auto-stop</code> |
| <code>SettingsView</code> | 静默超时时长四档按钮组容器 | <code>settings-page-detection-group-silence-timeout</code> |
| <code>SettingsView</code> | 四档阈值选项按钮（动态项 <code>5\|10\|15\|30</code>） | <code>settings-page-detection-btn-timeout-5</code><br /><code>settings-page-detection-btn-timeout-10</code><br /><code>settings-page-detection-btn-timeout-15</code><br /><code>settings-page-detection-btn-timeout-30</code> |

---

## 7. 异常、边界与非功能约束

- <b>跨平台一致性（macOS / Windows）</b>：全链路纯运行于前端音频管线（<code>RealAudioCapture</code> + <code>SilenceAutoStopMonitor</code> + <code>useMeetingStore</code>），不依赖 macOS CoreAudio 进程音频查询或平台特有系统调用，macOS 与 Windows 判定阈值、倒计时与归档行为 100% 一致。
- <b>防瞬态噪声误清零与性能红线</b>：
  - <code>minVoiceHoldMs = 250ms</code> 过滤键盘单次敲击/电流毛刺；
  - <code>MeetingPipelineService</code> 仅在整数秒倒计时或 <code>phase</code> 跃迁时同步 Store，不在 20ms\~50ms 音频帧回调内调用 Zustand <code>set()</code>，防止 <code>InMeetingWorkbench</code> 高频重渲；
  - 所有定时器（<code>silenceTickInterval</code>）在 <code>stop()</code> / <code>PAUSED</code> / 会议结束时强制清理，无后台悬空定时器。
- <b>隐私与公开仓库合规（Zero-Content Policy）</b>：
  - 严禁在控制台日志中打印任何 ASR 逐字稿文本内容（仅允许记录状态阶段、静默时长、剩余秒数等非内容元数据）；
  - 代码、注释、测试样例中严禁出现内部项目代号、企业实名、API Key 或真实私人会议文本。
- <b>Strict TDD 与门禁</b>：
  - 严格先编写 <code>SilenceAutoStopMonitor</code> 单元测试与 Store/组件集成测试（红），再落地实现（绿），最终通过 <code>tsc --noEmit</code>、Vitest 全量单测及 <code>scripts/verify-gates.sh</code>。

---

## 8. <code>AC-01..AC-06</code> → 自动化测试验证矩阵（QA 验收基准）

| AC-ID | 上游验收标准摘要 | 验证层级 | 测试文件建议 & 核心 Given-When-Then 断言 |
| --- | --- | --- | --- |
| <b>AC-01</b> | 录音态连续静音且无新有效转写达阈值（默认 5m）触发 60s 倒计时且采集不中断；达阈值前有效人声或新转写清零重计 | Unit + Store Integration | <code>src/audio/__tests__/silenceAutoStopMonitor.test.ts</code>：<br />1) Given <code>enabled=true, threshold=5m, status=RECORDING</code>；When 持续喂入 <code>rms=0.005</code>（\<0.02）且无转写推进时钟至 <code>299s</code>；Then <code>phase==='monitoring'</code>；推进至 <code>300s</code>；Then <code>phase==='countdown'</code>, <code>countdownRemainingSeconds===60</code>, 音频采集未停止。<br />2) Given 已静默 <code>240s</code>；When 喂入连续 <code>>=250ms</code> 的 <code>rms=0.05</code> 或有效转写 <code>"好的"</code>；Then <code>silenceElapsedMs===0</code> 且继续 <code>monitoring</code>；若仅单帧 <code>50ms</code> 毛刺脉冲，不误清零。<br />3) 纯标点/空白转写（<code>"   "</code>、<code>"..."</code>）不重置静默计时。 |
| <b>AC-02</b> | 主工作台与悬浮胶囊双端同步展示 60s 倒计时，支持「继续录音」与「立即结束」 | Component Integration (RTL) | <code>src/components/__tests__/InMeetingWorkbenchAutoStop.test.tsx</code>  • <code>src/components/__tests__/FloatingPill.test.tsx</code>：<br />1) Given Store 处于 <code>phase='countdown', countdownRemainingSeconds=45</code>；When 分别渲染 <code>InMeetingWorkbench</code> 与 <code>FloatingPill</code>；Then 两端均通过 <code>data-testid</code> 渲染 <code>45s</code> 与「继续录音」「立即结束」按钮。<br />2) 点击任一端 <code>*-btn-keep-recording</code>：Then 倒计时条/胶囊倒计时态消失，<code>phase==='monitoring'</code>, <code>silenceElapsedMs===0</code>。<br />3) 点击任一端 <code>*-btn-stop-now</code>：Then 倒计时清除并触发 <code>endMeeting()</code> 一次。 |
| <b>AC-03</b> | 60s 倒计时期间未手动点击按钮，复现有效人声或新有效转写自动取消倒计时并无缝续录，语音与转写不丢失 | Unit + Pipeline Integration | <code>src/audio/__tests__/silenceAutoStopMonitor.test.ts</code>  • <code>meetingPipelineService</code> 测试：<br />1) Given <code>phase==='countdown', countdownRemainingSeconds===22</code>；When 喂入有效人声（<code>rms=0.08</code> 持续 <code>>=250ms</code>）或调用 <code>onTranscriptEvent</code> 产出新文本 <code>"我们补充一个点"</code>；Then <code>phase</code> 自动回到 <code>'monitoring'</code>, <code>countdownRemainingSeconds===null</code>, <code>silenceElapsedMs===0</code>。<br />2) 验证倒计时期间音频采集未被暂停，新转写完整写入 <code>useMeetingStore.getState().transcripts</code>。 |
| <b>AC-04</b> | 倒计时归零自动走标准 <code>endMeeting</code> 排空、封盘、生成纪要并归档；并发触发时幂等不重复归档/总结 | Unit + Store Integration | <code>src/store/__tests__/useMeetingStoreAutoStop.test.ts</code>：<br />1) Given <code>phase==='countdown', countdownRemainingSeconds===1</code> 且含历史转写；When 推进 <code>1s</code> 归零；Then 依次调用 <code>asrSessionDrain</code> → <code>finishLocalRecording</code> → 纪要生成 → <code>historyMeetings</code> 新增 1 条记录，<code>status==='ENDED'</code>，并设置 <code>lastAutoStoppedNotice</code>。<br />2) Given 归零瞬间同时并发调用 <code>triggerAutoStopEndMeeting()</code> 与 <code>endMeeting()</code>；Then 排空、封盘、纪要生成与历史写入均严格执行 <b>1 次</b>。 |
| <b>AC-05</b> | 手动暂停（<code>PAUSED</code>）期间隔离不累计、不触发、清除已有倒计时，恢复 <code>RECORDING</code> 后从 <code>0</code> 重计 | Unit + Store Integration | <code>src/store/__tests__/useMeetingStoreAutoStop.test.ts</code>：<br />1) Given <code>phase==='countdown', countdownRemainingSeconds===30</code>；When 调用 <code>pauseMeeting()</code>；Then <code>status==='PAUSED'</code>, <code>autoStopState.phase==='idle'</code>, <code>countdownRemainingSeconds===null</code>。<br />2) When 在 <code>PAUSED</code> 态停留超过 <code>30 分钟</code>；Then 不触发倒计时也不调用 <code>endMeeting()</code>。<br />3) When 调用 <code>resumeMeeting()</code>；Then <code>status==='RECORDING'</code>, <code>silenceElapsedMs===0</code>，需重新累计完整设定阈值才触发倒计时。 |
| <b>AC-06</b> | 设置页「智能会议感知」新增默认开启开关与 <code>5/10/15/30</code> 四档（默认 5m）持久化并实时生效（关开关清倒计时，换档不瞬时强切） | Component Integration + Store Unit | <code>src/components/__tests__/SettingsViewAutoStop.test.tsx</code>  • Store 测试：<br />1) 首次加载（无旧配置或旧配置缺字段）：断言开关默认 <code>checked=true</code>、<code>5 分钟</code> 激活且无自由数字输入框；点击 <code>15 分钟</code> 后重新 <code>loadStoredDetectionSettings()</code> 持久化返回 <code>15</code>。<br />2) 关闭开关：断言四档按钮全部 <code>disabled</code>；若当前处于录音倒计时态，倒计时立即清除且停止计时。<br />3) 录音中已静默 <code>7 分钟</code>（阈值 <code>15 分钟</code>），切换阈值为 <code>5 分钟</code>：断言平滑进入 <code>60s</code> 倒计时（<code>phase==='countdown', countdownRemainingSeconds===60</code>），<b>绝不</b>直接调用 <code>endMeeting()</code> 瞬时强切；倒计时中再切回 <code>15 分钟</code> 则自动退出倒计时回到 <code>monitoring</code>。 |

---

## 9. 假设与待确认项（Open Questions）

- <b>已采用合理工程假设</b>：
  1. <b>人声能量判定阈值</b>：复用 <code>RealAudioCapture.calculateRms</code> 的 <code>[0, 1]</code> 归一化量纲，默认 <code>voiceRmsThreshold = 0.02</code> 配合 <code>minVoiceHoldMs = 250ms</code> 过滤瞬态敲击噪音，并作为独立可配置常量置于 <code>SilenceAutoStopMonitor</code> 中，后续如需微调灵敏度零侵入。
  2. <b>无转写静默会议的归档</b>：当用户在空房间误开录音 5 分钟后自动停止（<code>transcripts.length === 0</code> 且 <code>elapsedSeconds >= 300</code>），严格沿用既有 <code>endMeeting()</code> 语义——封盘保存本地音频并归档历史记录，跳过 LLM 纪要生成，不报异常。
  3. <b>主工作台提示形态</b>：采用顶部非阻塞内联琥珀色倒计时条（而非阻塞全屏弹窗），避免遮挡用户正在查看的逐字稿或洞察卡片，同时与 <code>360×42px</code> 悬浮胶囊保持一致的 Operate Mode 克制视觉语言。
- <b>待确认阻塞项</b>：<b>无高阻塞问题</b>。请主人审阅本 Executable Spec、状态机图与双端交互 HTML 原型；获批后我将按 SOP 更新状态为 <code>Approved 已批准</code>、写入 <code>Dev Log</code>，并将 <code>TINGXU-REQ-4</code> 流转至 <code>Ready 待排期</code> 移交 <code>项目经理</code> 排期开发。

---

## 10. Spec 就绪门禁（DoR for Implementation）

- [x] 上游 <code>AC-01..AC-06</code> 均已 100% 映射到第 8 节自动化测试验证矩阵
- [x] 严格继承上游 4 条 <code>Out of Scope</code> 防跑偏红线，未私自增加 macOS 进程音频检测或自由数字输入
- [x] <code>MeetingDetectionSettings</code>、<code>AutoStopState</code>、<code>SilenceAutoStopMonitor</code> 与 <code>useMeetingStore</code> 接口契约已与 <code>zhucl1006/tingxu</code> 源码现状对齐
- [x] 双端交互 HTML 原型（含主工作台、360×42px 悬浮胶囊、设置页、UI 五态矩阵）与 Archify 状态机图均已内嵌归档
- [x] 全部新增 UI 元素 <code>data-testid</code> 已按 <code>AGENTS.md</code> Gate 5 规范锁定
- [x] 已获主人通过 Orca Item #16 审批定稿（Design Gate）
