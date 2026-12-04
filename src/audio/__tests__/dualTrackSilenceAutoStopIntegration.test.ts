import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { useMeetingStore } from '../../store/useMeetingStore';
import { MeetingPipelineService } from '../meetingPipelineService';
import { DEFAULT_DETECTION_SETTINGS } from '../../types/meeting';

const mockInvoke = vi.fn().mockResolvedValue(undefined);
const mockUnlisten = vi.fn();
let systemAudioChunkListener: ((event: { payload: string }) => void) | null = null;

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn().mockImplementation((event: string, cb: (ev: { payload: string }) => void) => {
    if (event === 'tingxu://system-audio-chunk') {
      systemAudioChunkListener = cb;
    }
    return Promise.resolve(mockUnlisten);
  }),
}));

vi.mock('../realStreamingAsrClient', () => ({
  RealStreamingAsrClient: vi.fn().mockImplementation(() => ({
    connect: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn(),
    isConnected: vi.fn().mockReturnValue(true),
    sendPcmChunk: vi.fn(),
    finish: vi.fn().mockResolvedValue('complete'),
  })),
  streamingAsrUrl: vi.fn().mockReturnValue('ws://127.0.0.1:8765/gateway/v1/streaming-asr'),
}));

function encodeInt16ToBase64(amplitude: number, sampleCount = 400): string {
  const int16 = new Int16Array(sampleCount).fill(amplitude);
  const bytes = new Uint8Array(int16.buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

describe('RealAudioCapture + MeetingPipelineService + SilenceAutoStopMonitor 双轨交错真实集成测试 (P1-1)', () => {
  let service: MeetingPipelineService;
  let mockProcessor: {
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    onaudioprocess: ((e: unknown) => void) | null;
  };
  let mockMicTrack: { stop: ReturnType<typeof vi.fn>; onended: (() => void) | null };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    systemAudioChunkListener = null;
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};

    mockMicTrack = { stop: vi.fn(), onended: null };
    const mockMicStream = {
      getTracks: () => [mockMicTrack],
      getAudioTracks: () => [mockMicTrack],
    };
    Object.defineProperty(global.navigator, 'mediaDevices', {
      value: {
        getUserMedia: vi.fn().mockResolvedValue(mockMicStream),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
      configurable: true,
      writable: true,
    });

    mockProcessor = {
      connect: vi.fn(),
      disconnect: vi.fn(),
      onaudioprocess: null,
    };

    class MockWebAudioContext {
      public state = 'running';
      public sampleRate = 16000;
      public currentTime = 0;
      public destination = {};
      public createMediaStreamSource = vi.fn().mockReturnValue({
        connect: vi.fn(),
        disconnect: vi.fn(),
      });
      public createBiquadFilter = vi.fn().mockReturnValue({
        type: 'highpass',
        frequency: { value: 80 },
        connect: vi.fn(),
        disconnect: vi.fn(),
      });
      public createGain = vi.fn().mockReturnValue({
        gain: { value: 0, setValueAtTime: vi.fn() },
        connect: vi.fn(),
        disconnect: vi.fn(),
      });
      public createScriptProcessor = vi.fn().mockReturnValue(mockProcessor);
      public resume = vi.fn().mockResolvedValue(undefined);
      public close = vi.fn().mockResolvedValue(undefined);
    }

    vi.stubGlobal('AudioContext', MockWebAudioContext);
    (window as unknown as Record<string, unknown>).webkitAudioContext = MockWebAudioContext;

    useMeetingStore.getState().resetMeeting();
    useMeetingStore.setState({
      historyMeetings: [],
      activeSummaryMeeting: null,
      meetingDetectionSettings: {
        ...DEFAULT_DETECTION_SETTINGS,
        autoStopOnSilence: true,
        autoStopSilenceMinutes: 5,
      },
    });

    service = new MeetingPipelineService();
  });

  afterEach(async () => {
    await service.destroy();
    useMeetingStore.getState().resetMeeting();
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const pushLocalMicFrame = (amplitude: number, sampleCount = 400) => {
    expect(mockProcessor.onaudioprocess).toBeTypeOf('function');
    const samples = new Float32Array(sampleCount).fill(amplitude);
    mockProcessor.onaudioprocess!({
      inputBuffer: {
        getChannelData: () => samples,
      },
      outputBuffer: {
        numberOfChannels: 1,
        getChannelData: () => new Float32Array(sampleCount),
      },
    });
  };

  const pushRemoteSystemChunk = (base64Payload: string) => {
    expect(systemAudioChunkListener).toBeTypeOf('function');
    systemAudioChunkListener!({ payload: base64Payload });
  };

  it('AC-01：ScreenCaptureKit 双轨采集下本地闭麦静音帧 (0.0002) 与远端持续发言 (Int16=5000) 按 25ms 交错推帧，跨过 5 分钟阈值绝不错误进入 countdown', async () => {
    const remoteVoicePayload = encodeInt16ToBase64(5000);
    const remoteSilencePayload = encodeInt16ToBase64(0);

    service.attach();
    useMeetingStore.getState().startMeeting('双轨交错 AC-01 集成验证');

    await vi.waitFor(() => {
      expect(mockProcessor.onaudioprocess).toBeTypeOf('function');
      expect(systemAudioChunkListener).toBeTypeOf('function');
      expect(useMeetingStore.getState().isSystemAudioActive).toBe(true);
    });

    // 先静默推进到 299 秒（即将触达 300s 阈值）
    await vi.advanceTimersByTimeAsync(299_000);
    expect(useMeetingStore.getState().autoStopState.phase).toBe('monitoring');

    // 在无任何 ASR 出字的情况下，模拟远端参会者持续发言 2 秒，同时本地闭麦静音帧每 25ms 交错推入
    for (let i = 0; i < 40; i++) {
      pushRemoteSystemChunk(remoteVoicePayload);
      await vi.advanceTimersByTimeAsync(25);
      pushLocalMicFrame(0.0002);
      await vi.advanceTimersByTimeAsync(25);
    }

    // 此时总流逝已达 301 秒（超过 5 分钟阈值），因远端持续发言且未被本地静音帧打断，必须保持在 monitoring
    expect(useMeetingStore.getState().autoStopState.phase).toBe('monitoring');
    expect(useMeetingStore.getState().autoStopState.countdownRemainingSeconds).toBeNull();

    // 验证远端单声道 < 250ms 瞬态毛刺后回落静音帧（amplitude=0, rms=0 <= 0.01）能清空 system 保持起点，不与后续单帧毛刺叠加
    await vi.advanceTimersByTimeAsync(290_000);
    pushRemoteSystemChunk(remoteVoicePayload); // t=0ms 毛刺起点
    await vi.advanceTimersByTimeAsync(100);
    pushRemoteSystemChunk(remoteSilencePayload); // t=100ms 远端回落静音 (rms=0)
    await vi.advanceTimersByTimeAsync(400);
    pushRemoteSystemChunk(remoteVoicePayload); // t=500ms 再次出现单帧 25ms 毛刺
    await vi.advanceTimersByTimeAsync(25);
    pushRemoteSystemChunk(remoteSilencePayload);

    // 再推进 11 秒补足自上次有效发言以来的 300s 静默（含 1s tick 对齐余量） -> 应正常进入 countdown（证明瞬态毛刺未误重置）
    await vi.advanceTimersByTimeAsync(11_000);
    expect(useMeetingStore.getState().autoStopState.phase).toBe('countdown');
  });

  it('AC-03：进入 countdown 后无 ASR 出字，远端持续人声 (Int16=5000) 与本地静音 (0.0002) 按 25ms 交错满 250ms 立即自愈恢复 monitoring', async () => {
    const remoteVoicePayload = encodeInt16ToBase64(5000);

    service.attach();
    useMeetingStore.getState().startMeeting('双轨交错 AC-03 自愈验证');

    await vi.waitFor(() => {
      expect(mockProcessor.onaudioprocess).toBeTypeOf('function');
      expect(systemAudioChunkListener).toBeTypeOf('function');
    });

    // 持续双轨静音满 300s 进入 countdown
    pushLocalMicFrame(0.0002);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(useMeetingStore.getState().autoStopState.phase).toBe('countdown');
    expect(useMeetingStore.getState().autoStopState.countdownRemainingSeconds).toBe(60);

    // 在 ASR 暂未出字（如 8s 分块 HTTP ASR 窗口内）时，远端参会者开口发言，与本地静音按 25ms 交错推入 6 轮（300ms >= 250ms）
    for (let i = 0; i < 6; i++) {
      pushRemoteSystemChunk(remoteVoicePayload);
      await vi.advanceTimersByTimeAsync(25);
      pushLocalMicFrame(0.0002);
      await vi.advanceTimersByTimeAsync(25);
    }

    expect(useMeetingStore.getState().autoStopState.phase).toBe('monitoring');
    expect(useMeetingStore.getState().autoStopState.countdownRemainingSeconds).toBeNull();
  });
});
