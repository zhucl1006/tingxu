import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { useMeetingStore } from '../../store/useMeetingStore';
import { MeetingPipelineService } from '../meetingPipelineService';
import { RealAudioCapture } from '../realAudioCapture';
import { RealStreamingAsrClient } from '../realStreamingAsrClient';
import { DEFAULT_DETECTION_SETTINGS } from '../../types/meeting';

const mockCaptureInstance: any = {
  start: vi.fn().mockResolvedValue(undefined),
  stop: vi.fn().mockResolvedValue(undefined),
  startSystemAudioCapture: vi.fn().mockResolvedValue(undefined),
  stopSystemAudioCapture: vi.fn().mockResolvedValue(undefined),
  switchDevice: vi.fn().mockResolvedValue(undefined),
  setCaptureMode: vi.fn().mockResolvedValue(undefined),
  isCapturing: vi.fn().mockReturnValue(true),
};

vi.mock('../realAudioCapture', () => ({
  RealAudioCapture: vi.fn().mockImplementation((options: any) => {
    mockCaptureInstance._options = options;
    return mockCaptureInstance;
  }),
}));

const mockAsrInstance: any = {
  connect: vi.fn().mockResolvedValue(undefined),
  disconnect: vi.fn(),
  isConnected: vi.fn().mockReturnValue(true),
  sendPcmChunk: vi.fn(),
  finish: vi.fn().mockResolvedValue('complete'),
};

vi.mock('../realStreamingAsrClient', () => ({
  RealStreamingAsrClient: vi.fn().mockImplementation((options: any) => {
    mockAsrInstance._options = options;
    return mockAsrInstance;
  }),
  streamingAsrUrl: vi.fn().mockReturnValue('ws://127.0.0.1:8765/gateway/v1/streaming-asr'),
}));

describe('MeetingPipelineService - 静音自动停止双信号接入与防抖节流 (TDD)', () => {
  let service: MeetingPipelineService;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    useMeetingStore.getState().resetMeeting();
    useMeetingStore.setState({
      historyMeetings: [],
      activeSummaryMeeting: null,
      meetingDetectionSettings: { ...DEFAULT_DETECTION_SETTINGS, autoStopSilenceMinutes: 5 },
    });
    service = new MeetingPipelineService();
  });

  afterEach(async () => {
    await service.destroy();
    useMeetingStore.getState().resetMeeting();
    vi.useRealTimers();
  });

  it('AC-01 & AC-03：持续静默 5 分钟进入 60s 倒计时；倒计时期间新转写自愈并完整保留逐字稿', async () => {
    service.attach();
    useMeetingStore.getState().startMeeting('管道静默检测测试');

    await vi.waitFor(() => {
      expect(RealAudioCapture).toHaveBeenCalled();
      expect(RealStreamingAsrClient).toHaveBeenCalled();
    });

    // 推进 5 分钟 (300 秒)
    await vi.advanceTimersByTimeAsync(300_000);
    expect(useMeetingStore.getState().autoStopState.phase).toBe('countdown');
    expect(useMeetingStore.getState().autoStopState.countdownRemainingSeconds).toBe(60);

    // 倒计时进行中推送一条有效 ASR FINAL 事件 -> 自愈回到 monitoring 且逐字稿保留
    mockAsrInstance._options.onTranscriptEvent({
      type: 'FINAL',
      id: 'seg-resume-1',
      source: 'mic',
      text: '我们继续确认上线时间窗口',
      beginTimeMs: 305_000,
      endTimeMs: 307_000,
    });

    expect(useMeetingStore.getState().autoStopState.phase).toBe('monitoring');
    expect(useMeetingStore.getState().autoStopState.countdownRemainingSeconds).toBeNull();
    expect(useMeetingStore.getState().transcripts.map((t) => t.text)).toContain(
      '我们继续确认上线时间窗口'
    );
  });

  it('高频 RMS 回调在监控期内不触发高频 setAutoStopSnapshot', async () => {
    const spy = vi.spyOn(useMeetingStore.getState(), 'setAutoStopSnapshot');
    service.attach();
    useMeetingStore.getState().startMeeting('RMS 节流测试');

    await vi.waitFor(() => {
      expect(RealAudioCapture).toHaveBeenCalled();
    });

    const callCountAfterStart = spy.mock.calls.length;
    for (let i = 0; i < 50; i++) {
      mockCaptureInstance._options.onRmsLevel(0.002);
      await vi.advanceTimersByTimeAsync(20);
    }

    expect(spy.mock.calls.length).toBe(callCountAfterStart);
  });

  it('PAUSED 状态立刻清除定时器并停止静音监控，resume 后重新从 0 累计', async () => {
    service.attach();
    useMeetingStore.getState().startMeeting('暂停清理定时器测试');

    await vi.waitFor(() => {
      expect(RealAudioCapture).toHaveBeenCalled();
    });

    await vi.advanceTimersByTimeAsync(290_000);
    await useMeetingStore.getState().pauseMeeting();
    expect(useMeetingStore.getState().autoStopState.phase).toBe('idle');

    // 在 PAUSED 下再流逝 10 分钟也不能进入倒计时
    await vi.advanceTimersByTimeAsync(600_000);
    expect(useMeetingStore.getState().autoStopState.phase).toBe('idle');

    // resume 后重新从 0 累计，290 秒时未满 300 秒
    useMeetingStore.getState().resumeMeeting();
    await vi.advanceTimersByTimeAsync(290_000);
    expect(useMeetingStore.getState().autoStopState.phase).toBe('monitoring');

    // 再过 10 秒达到 300 秒进入倒计时
    await vi.advanceTimersByTimeAsync(10_000);
    expect(useMeetingStore.getState().autoStopState.phase).toBe('countdown');
  });

  it('AC-01 & AC-04：管道全链路静默 5 分钟 + 60 秒倒计时归零后，自动调用 endMeeting 完成排空与归档', async () => {
    service.attach();
    useMeetingStore.getState().startMeeting('全链路自动归档测试');

    await vi.waitFor(() => {
      expect(RealAudioCapture).toHaveBeenCalled();
      expect(RealStreamingAsrClient).toHaveBeenCalled();
    });

    // 先产生一条有效转写与时长，随后完全静默
    mockAsrInstance._options.onTranscriptEvent({
      type: 'FINAL',
      id: 'seg-e2e-1',
      source: 'mic',
      text: '开场确认一条结论',
      beginTimeMs: 1_000,
      endTimeMs: 3_000,
    });
    useMeetingStore.setState({ elapsedSeconds: 360 });

    // 推进 301s（覆盖至多 1s 的 tick 对齐余量）进入倒计时
    await vi.advanceTimersByTimeAsync(301_000);
    expect(useMeetingStore.getState().autoStopState.phase).toBe('countdown');
    expect(useMeetingStore.getState().autoStopState.countdownRemainingSeconds).toBe(60);

    // 再推进 60s 倒计时归零
    await vi.advanceTimersByTimeAsync(60_000);

    await vi.waitFor(() => {
      expect(useMeetingStore.getState().status).toBe('ENDED');
    });
    expect(mockAsrInstance.finish).toHaveBeenCalledTimes(1);
    expect(useMeetingStore.getState().historyMeetings).toHaveLength(1);
    expect(useMeetingStore.getState().autoStopState.lastAutoStoppedNotice).toBe(
      '检测到会议持续静默，已自动停止录音并完成归档'
    );
  });

  it('AC-03 & AC-06：倒计时中连续人声 (>=250ms) 自愈，以及录音中切换阈值/关闭开关实时生效', async () => {
    service.attach();
    useMeetingStore.getState().startMeeting('热切换与人声自愈测试');

    await vi.waitFor(() => {
      expect(RealAudioCapture).toHaveBeenCalled();
    });

    // 静默 300s 进入倒计时
    await vi.advanceTimersByTimeAsync(300_000);
    expect(useMeetingStore.getState().autoStopState.phase).toBe('countdown');

    // 1. 调大阈值 5m -> 15m：立即退出倒计时回到 monitoring
    await useMeetingStore.getState().updateMeetingDetectionSettings({
      autoStopSilenceMinutes: 15,
    });
    expect(useMeetingStore.getState().autoStopState.phase).toBe('monitoring');

    // 2. 调小阈值 15m -> 5m（当前已静默 > 5m）：平滑进入 60s 倒计时
    await useMeetingStore.getState().updateMeetingDetectionSettings({
      autoStopSilenceMinutes: 5,
    });
    expect(useMeetingStore.getState().autoStopState.phase).toBe('countdown');
    expect(useMeetingStore.getState().autoStopState.countdownRemainingSeconds).toBe(60);

    // 3. 连续 >= 250ms 有效人声自愈退出倒计时
    mockCaptureInstance._options.onRmsLevel(0.05);
    await vi.advanceTimersByTimeAsync(250);
    mockCaptureInstance._options.onRmsLevel(0.05);
    expect(useMeetingStore.getState().autoStopState.phase).toBe('monitoring');

    // 4. 再次进入倒计时后关闭开关 -> 立即停止倒计时进入 idle
    await vi.advanceTimersByTimeAsync(301_000);
    expect(useMeetingStore.getState().autoStopState.phase).toBe('countdown');
    await useMeetingStore.getState().updateMeetingDetectionSettings({
      autoStopOnSilence: false,
    });
    expect(useMeetingStore.getState().autoStopState.phase).toBe('idle');
  });
});
