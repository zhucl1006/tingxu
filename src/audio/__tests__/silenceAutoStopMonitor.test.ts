import { describe, it, expect, vi } from 'vitest';
import {
  SilenceAutoStopMonitor,
  isEffectiveTranscriptText,
} from '../silenceAutoStopMonitor';

describe('isEffectiveTranscriptText', () => {
  it('空串、纯空白与纯标点符号不视为有效发言', () => {
    expect(isEffectiveTranscriptText('')).toBe(false);
    expect(isEffectiveTranscriptText('   \n\t  ')).toBe(false);
    expect(isEffectiveTranscriptText('...')).toBe(false);
    expect(isEffectiveTranscriptText('。。。？！，—')).toBe(false);
    expect(isEffectiveTranscriptText('!@#$%^&*()_+-=')).toBe(false);
  });

  it('包含至少 1 个有效文字或字母数字时返回 true', () => {
    expect(isEffectiveTranscriptText('好')).toBe(true);
    expect(isEffectiveTranscriptText('  嗯。  ')).toBe(true);
    expect(isEffectiveTranscriptText('OK!')).toBe(true);
    expect(isEffectiveTranscriptText('1')).toBe(true);
  });
});

describe('SilenceAutoStopMonitor (AC-01, AC-03, AC-06 TDD)', () => {
  it('AC-01：持续静音达到默认 5 分钟阈值时进入 60s 倒计时，并逐秒递减直至归零触发回调', () => {
    const onStateChange = vi.fn();
    const onCountdownExpired = vi.fn();
    const monitor = new SilenceAutoStopMonitor({}, { onStateChange, onCountdownExpired });

    monitor.start(0);
    expect(monitor.getSnapshot()).toEqual({
      phase: 'monitoring',
      silenceElapsedMs: 0,
      countdownRemainingSeconds: null,
      triggerReason: null,
    });

    // 4 分 59 秒时仍处于 monitoring
    monitor.tick(299_000);
    expect(monitor.getSnapshot().phase).toBe('monitoring');
    expect(monitor.getSnapshot().silenceElapsedMs).toBe(299_000);
    expect(monitor.getSnapshot().countdownRemainingSeconds).toBeNull();
    expect(onCountdownExpired).not.toHaveBeenCalled();

    // 到达 300_000ms (5 分钟) 平滑进入 60s 倒计时
    monitor.tick(300_000);
    expect(monitor.getSnapshot()).toEqual({
      phase: 'countdown',
      silenceElapsedMs: 300_000,
      countdownRemainingSeconds: 60,
      triggerReason: 'silence_timeout',
    });

    // 推进 1 秒 -> 59s
    monitor.tick(301_000);
    expect(monitor.getSnapshot().countdownRemainingSeconds).toBe(59);
    expect(onCountdownExpired).not.toHaveBeenCalled();

    // 推进到 59 秒 -> 1s
    monitor.tick(359_000);
    expect(monitor.getSnapshot().countdownRemainingSeconds).toBe(1);
    expect(onCountdownExpired).not.toHaveBeenCalled();

    // 到达 360_000ms -> 倒计时归零，进入 stopping 并触发一次 onCountdownExpired
    monitor.tick(360_000);
    expect(monitor.getSnapshot().phase).toBe('stopping');
    expect(monitor.getSnapshot().countdownRemainingSeconds).toBeNull();
    expect(onCountdownExpired).toHaveBeenCalledTimes(1);

    // 再次 tick 不重复触发 onCountdownExpired
    monitor.tick(361_000);
    expect(onCountdownExpired).toHaveBeenCalledTimes(1);
  });

  it('过滤 < 250ms 的单帧或瞬态敲击毛刺，仅连续 >= 250ms 超过 voiceRmsThreshold 才重置静默', () => {
    const onStateChange = vi.fn();
    const onCountdownExpired = vi.fn();
    const monitor = new SilenceAutoStopMonitor(
      { silenceThresholdMs: 300_000, voiceRmsThreshold: 0.02, minVoiceHoldMs: 250 },
      { onStateChange, onCountdownExpired }
    );

    monitor.start(0);
    monitor.tick(200_000);

    // 瞬态毛刺：0.08 仅持续 150ms 后回落
    monitor.reportAudioRms(0.08, 200_000);
    monitor.reportAudioRms(0.08, 200_150);
    monitor.reportAudioRms(0.005, 200_200);
    expect(monitor.getSnapshot().silenceElapsedMs).toBe(200_200);

    // 连续有效人声：>= 250ms 超过 0.02
    monitor.reportAudioRms(0.05, 210_000);
    monitor.reportAudioRms(0.05, 210_120);
    monitor.reportAudioRms(0.05, 210_250);
    expect(monitor.getSnapshot().silenceElapsedMs).toBe(0);

    // 到 300_000ms 时因为已在 210_250ms 重置，累计仅 89_750ms，不进入倒计时
    monitor.tick(300_000);
    expect(monitor.getSnapshot().phase).toBe('monitoring');
    expect(monitor.getSnapshot().silenceElapsedMs).toBe(89_750);
  });

  it('AC-03：倒计时期间检测到有效人声 (>=250ms) 或有效转写立即自愈退回 monitoring', () => {
    const onStateChange = vi.fn();
    const onCountdownExpired = vi.fn();
    const monitor = new SilenceAutoStopMonitor({}, { onStateChange, onCountdownExpired });

    monitor.start(0);
    monitor.tick(300_000);
    expect(monitor.getSnapshot().phase).toBe('countdown');
    expect(monitor.getSnapshot().countdownRemainingSeconds).toBe(60);

    // 1. 纯标点或空转写不取消倒计时
    monitor.reportTranscriptText('...', 310_000);
    monitor.reportTranscriptText('   ', 311_000);
    expect(monitor.getSnapshot().phase).toBe('countdown');

    // 2. 有效转写 (INTERIM/FINAL) 立即取消倒计时并重置静默
    monitor.reportTranscriptText('大家继续看下一个议题', 315_000);
    expect(monitor.getSnapshot()).toEqual({
      phase: 'monitoring',
      silenceElapsedMs: 0,
      countdownRemainingSeconds: null,
      triggerReason: null,
    });
    expect(onCountdownExpired).not.toHaveBeenCalled();

    // 再次静默 300_000ms 进入第二次倒计时，再由人声自愈
    monitor.tick(615_000);
    expect(monitor.getSnapshot().phase).toBe('countdown');

    monitor.reportAudioRms(0.04, 620_000);
    monitor.reportAudioRms(0.04, 620_250);
    expect(monitor.getSnapshot().phase).toBe('monitoring');
    expect(monitor.getSnapshot().silenceElapsedMs).toBe(0);
    expect(monitor.getSnapshot().countdownRemainingSeconds).toBeNull();
  });

  it('keepRecording 立即退出倒计时并从 0 重新累计', () => {
    const monitor = new SilenceAutoStopMonitor(
      {},
      { onStateChange: vi.fn(), onCountdownExpired: vi.fn() }
    );
    monitor.start(0);
    monitor.tick(300_000);
    expect(monitor.getSnapshot().phase).toBe('countdown');

    monitor.keepRecording(320_000);
    expect(monitor.getSnapshot()).toEqual({
      phase: 'monitoring',
      silenceElapsedMs: 0,
      countdownRemainingSeconds: null,
      triggerReason: null,
    });
  });

  it('AC-06：录音中热切换规则 — 开关关闭、开关打开、调大阈值与调小阈值边界', () => {
    const onStateChange = vi.fn();
    const onCountdownExpired = vi.fn();
    const monitor = new SilenceAutoStopMonitor(
      { enabled: true, silenceThresholdMs: 900_000 }, // 15 分钟
      { onStateChange, onCountdownExpired }
    );

    monitor.start(0);
    monitor.tick(400_000); // 已静默 400s (> 5 分钟)
    expect(monitor.getSnapshot().phase).toBe('monitoring');

    // 1. 调小阈值 (15m -> 5m)：已超过新阈值时平滑进入完整 60s 倒计时，绝不瞬时强切
    monitor.updateConfig({ silenceThresholdMs: 300_000 }, 400_000);
    expect(monitor.getSnapshot().phase).toBe('countdown');
    expect(monitor.getSnapshot().countdownRemainingSeconds).toBe(60);
    expect(onCountdownExpired).not.toHaveBeenCalled();

    // 推进 20s -> 剩余 40s，累计静默 420s
    monitor.tick(420_000);
    expect(monitor.getSnapshot().countdownRemainingSeconds).toBe(40);

    // 2. 倒计时中再次调小（无更大变化）维持现有倒计时
    monitor.updateConfig({ silenceThresholdMs: 300_000 }, 420_000);
    expect(monitor.getSnapshot().phase).toBe('countdown');
    expect(monitor.getSnapshot().countdownRemainingSeconds).toBe(40);

    // 3. 调大阈值 (5m -> 15m)：新阈值 900s > 已累计 420s，立即退出倒计时回到 monitoring 并保留已累计时长
    monitor.updateConfig({ silenceThresholdMs: 900_000 }, 420_000);
    expect(monitor.getSnapshot().phase).toBe('monitoring');
    expect(monitor.getSnapshot().silenceElapsedMs).toBe(420_000);
    expect(monitor.getSnapshot().countdownRemainingSeconds).toBeNull();

    // 4. 录音中关闭开关：立即停止计时与倒计时，phase -> idle
    monitor.updateConfig({ enabled: false }, 430_000);
    expect(monitor.getSnapshot()).toEqual({
      phase: 'idle',
      silenceElapsedMs: 0,
      countdownRemainingSeconds: null,
      triggerReason: null,
    });

    // 关闭期间 tick 不累计
    monitor.tick(1_500_000);
    expect(monitor.getSnapshot().phase).toBe('idle');

    // 5. 录音中重新开启开关：从 0 重新开始累计
    monitor.updateConfig({ enabled: true }, 1_500_000);
    expect(monitor.getSnapshot()).toEqual({
      phase: 'monitoring',
      silenceElapsedMs: 0,
      countdownRemainingSeconds: null,
      triggerReason: null,
    });
  });

  it('高频 RMS 回调在监控期内不重复触发 onStateChange，避免不必要状态广播', () => {
    const onStateChange = vi.fn();
    const monitor = new SilenceAutoStopMonitor(
      {},
      { onStateChange, onCountdownExpired: vi.fn() }
    );

    monitor.start(0);
    expect(onStateChange).toHaveBeenCalledTimes(1); // idle -> monitoring

    for (let t = 50; t <= 10_000; t += 50) {
      monitor.reportAudioRms(0.001, t);
    }
    for (let s = 1000; s <= 10_000; s += 1000) {
      monitor.tick(s);
    }

    // 整个 monitoring 期间未发生 phase 或 countdownRemainingSeconds 变化
    expect(onStateChange).toHaveBeenCalledTimes(1);
  });

  it('P1-1 双轨交错（AC-01 & AC-03）：mic 静音与 system 持续人声（及反向）按 25ms 交错时独立保持窗口，满 250ms 正常重置静默并自愈退出倒计时', () => {
    const onStateChange = vi.fn();
    const onCountdownExpired = vi.fn();
    const monitor = new SilenceAutoStopMonitor(
      { silenceThresholdMs: 300_000, voiceRmsThreshold: 0.02, minVoiceHoldMs: 250 },
      { onStateChange, onCountdownExpired }
    );

    monitor.start(0);
    monitor.tick(299_000);
    expect(monitor.getSnapshot().silenceElapsedMs).toBe(299_000);

    // 场景 A：mic 静音 (0.0002) 与 system 远端持续发言 (0.25) 每 25ms 交错推入，跨过 300_000ms 阈值
    for (let step = 0; step <= 12; step++) {
      const tSys = 299_500 + step * 25;
      const tMic = tSys + 12;
      monitor.reportAudioRms(0.25, tSys, 'system');
      monitor.reportAudioRms(0.0002, tMic, 'mic');
    }

    // 远端已连续发言 300ms (>= 250ms)，不应被本地静音帧打断，静默计时已被重置，300_000ms tick 绝不进入 countdown
    monitor.tick(300_000);
    expect(monitor.getSnapshot().phase).toBe('monitoring');
    expect(monitor.getSnapshot().silenceElapsedMs).toBeLessThan(1_000);
    expect(onCountdownExpired).not.toHaveBeenCalled();

    // 推进 300_000ms 令其进入 countdown，验证无 ASR 出字下远端人声 + 本地静音交错自愈 (AC-03)
    monitor.tick(600_000);
    expect(monitor.getSnapshot().phase).toBe('countdown');
    expect(monitor.getSnapshot().countdownRemainingSeconds).toBe(60);

    for (let step = 0; step <= 10; step++) {
      const tMic = 610_000 + step * 25;
      const tSys = tMic + 10;
      monitor.reportAudioRms(0.0002, tMic, 'mic');
      monitor.reportAudioRms(0.25, tSys, 'system');
    }
    expect(monitor.getSnapshot().phase).toBe('monitoring');
    expect(monitor.getSnapshot().countdownRemainingSeconds).toBeNull();

    // 场景 B（反向）：system 静音 + mic 持续人声按 25ms 交错同样满 250ms 自愈退出 countdown
    monitor.tick(920_000);
    expect(monitor.getSnapshot().phase).toBe('countdown');

    for (let step = 0; step <= 10; step++) {
      const tMic = 925_000 + step * 25;
      const tSys = tMic + 10;
      monitor.reportAudioRms(0.22, tMic, 'mic');
      monitor.reportAudioRms(0.0001, tSys, 'system');
    }
    expect(monitor.getSnapshot().phase).toBe('monitoring');
    expect(monitor.getSnapshot().countdownRemainingSeconds).toBeNull();
  });

  it('P1-1 毛刺过滤：单声道 < 250ms 毛刺与两声道轮流交替 < 250ms 毛刺均不得叠加触发重置或自愈', () => {
    const monitor = new SilenceAutoStopMonitor(
      { silenceThresholdMs: 300_000, voiceRmsThreshold: 0.02, minVoiceHoldMs: 250 },
      { onStateChange: vi.fn(), onCountdownExpired: vi.fn() }
    );

    monitor.start(0);
    monitor.tick(300_000);
    expect(monitor.getSnapshot().phase).toBe('countdown');

    // 1. system 单声道 150ms 毛刺后回落静音，再隔 300ms 出现单帧毛刺 -> 不得跨静音累加
    monitor.reportAudioRms(0.15, 305_000, 'system');
    monitor.reportAudioRms(0.15, 305_150, 'system');
    monitor.reportAudioRms(0.001, 305_175, 'system');
    monitor.reportAudioRms(0.15, 305_500, 'system');
    monitor.reportAudioRms(0.001, 305_525, 'system');
    expect(monitor.getSnapshot().phase).toBe('countdown');

    // 1b. 即使 ScreenCaptureKit 在静默期不发静音帧，相隔 > 1s 后的单帧毛刺也不得与旧帧拼接
    monitor.reportAudioRms(0.15, 306_000, 'system');
    monitor.reportAudioRms(0.15, 308_000, 'system');
    expect(monitor.getSnapshot().phase).toBe('countdown');

    // 2. 两声道轮流在 < 250ms 内交替出现毛刺（mic 175ms -> 回落，紧接着 system 175ms -> 回落，总时长 350ms >= 250ms）
    // 各自连续时长均 < 250ms，绝不应跨声道叠加成有效人声！
    for (let t = 310_000; t <= 310_175; t += 25) {
      monitor.reportAudioRms(0.18, t, 'mic');
      monitor.reportAudioRms(0.001, t + 10, 'system');
    }
    monitor.reportAudioRms(0.001, 310_200, 'mic');
    for (let t = 310_180; t <= 310_355; t += 25) {
      monitor.reportAudioRms(0.18, t, 'system');
      monitor.reportAudioRms(0.001, t + 10, 'mic');
    }
    monitor.reportAudioRms(0.001, 310_380, 'system');

    expect(monitor.getSnapshot().phase).toBe('countdown');
  });

  it('P1-1 生命周期重置：stop/start、keepRecording 与 updateConfig 开关切换必须清空所有声道的保持窗口', () => {
    const monitor = new SilenceAutoStopMonitor(
      { silenceThresholdMs: 300_000, voiceRmsThreshold: 0.02, minVoiceHoldMs: 250 },
      { onStateChange: vi.fn(), onCountdownExpired: vi.fn() }
    );

    // 1. keepRecording 清空 system 声道残余保持起点
    monitor.start(0);
    monitor.reportAudioRms(0.2, 1_000, 'system');
    monitor.keepRecording(1_100);
    monitor.tick(10_000);
    // 若未清空 system 保持起点，10_100 - 1_000 >= 250 会把单帧毛刺误判为连续人声重置静默
    monitor.reportAudioRms(0.2, 10_100, 'system');
    expect(monitor.getSnapshot().silenceElapsedMs).toBe(9_000);

    // 2. stop -> start 清空残余保持起点
    monitor.reportAudioRms(0.2, 10_200, 'system');
    monitor.stop();
    monitor.start(20_000);
    monitor.tick(25_000);
    monitor.reportAudioRms(0.2, 25_100, 'system');
    expect(monitor.getSnapshot().silenceElapsedMs).toBe(5_100);

    // 3. updateConfig 关闭再开启清空残余保持起点
    monitor.reportAudioRms(0.2, 25_200, 'mic');
    monitor.updateConfig({ enabled: false }, 25_300);
    monitor.updateConfig({ enabled: true }, 30_000);
    monitor.tick(35_000);
    monitor.reportAudioRms(0.2, 35_100, 'mic');
    expect(monitor.getSnapshot().silenceElapsedMs).toBe(5_100);
  });
});
