import { create } from 'zustand';
import {
  MeetingState,
  MeetingStatus,
  TranscriptSegment,
  InsightCard,
  RevisionProposal,
  NavRoute,
  UserProfile,
  TaskItem,
  TaskStatus,
  HistoryMeeting,
  SpeakerVoiceprintProfile,
  RegisterSpeakerProfileInput,
  UiAppearanceSettings,
  DEFAULT_APPEARANCE_SETTINGS,
  VoiceprintConfigSettings,
  DEFAULT_VOICEPRINT_SETTINGS,
  VoiceprintPresetMode,
  VOICEPRINT_PRESET_CONFIGS,
  StorageSettings,
  DEFAULT_STORAGE_SETTINGS,
  DetectedMeetingApp,
  MeetingDetectionSettings,
  DEFAULT_DETECTION_SETTINGS,
  AutoStopSilenceMinutes,
  AUTO_STOP_SILENCE_OPTIONS,
  AUTO_STOP_COUNTDOWN_SECONDS,
  AutoStopPhase,
  AutoStopState,
  INITIAL_AUTO_STOP_STATE,
  SilenceMonitorSnapshot,
  SummaryDecisionItem,
  SummaryActionItem,
  SummaryRevisionProposal,
  MeetingChatMessage,
  MeetingAiCost,
  MeetingReferenceDoc,
  LocalAiUsageInput,
  ByokSettings,
  DEFAULT_BYOK_SETTINGS,
  LiveInsightSettings,
  DEFAULT_LIVE_INSIGHT_SETTINGS,
  MeetingTemplateId,
} from '../types/meeting';
import { InsightPatchApplier, InsightPatch } from '../engine/patchApplier';
import { getMeetingRepository } from '../storage/meetingRepository';
import { getSpeakerRegistry } from '../speaker/speakerRegistry';
import { getByokLlmClient, formatReferenceDocsContext } from '../api/byokLlmClient';
import { calculateDeepSeekTokenCostYuan } from '../api/deepseekSuiteClient';

import { finishLocalRecording, clearLocalMedia, deleteLocalMedia, getRecordingStorageUsage, pruneLocalRecordings } from '../audio/localRecording';

export type { AutoStopPhase, AutoStopState };
export { INITIAL_AUTO_STOP_STATE };

const AUTO_STOP_ARCHIVED_NOTICE = '检测到会议持续静默，已自动停止录音并完成归档';

const autoStopResetListeners = new Set<() => void>();

export function subscribeAutoStopReset(listener: () => void): () => void {
  autoStopResetListeners.add(listener);
  return () => {
    autoStopResetListeners.delete(listener);
  };
}

function normalizeAutoStopSilenceMinutes(
  value: unknown,
  fallback: AutoStopSilenceMinutes = DEFAULT_DETECTION_SETTINGS.autoStopSilenceMinutes
): AutoStopSilenceMinutes {
  if (typeof value === 'number' && (AUTO_STOP_SILENCE_OPTIONS as readonly number[]).includes(value)) {
    return value as AutoStopSilenceMinutes;
  }
  return fallback;
}

const patchApplier = new InsightPatchApplier();

// Local-First 本地优先持久化读取与写入：完全委托给 MeetingRepository 统一仓储模块
function loadStoredHistoryMeetings(): HistoryMeeting[] {
  return getMeetingRepository().getHistoryMeetings();
}

function saveStoredHistoryMeetings(meetings: HistoryMeeting[]) {
  getMeetingRepository().saveHistoryMeetings(meetings);
}

function loadStoredTasks(): TaskItem[] {
  return getMeetingRepository().getTasks();
}

function saveStoredTasks(tasks: TaskItem[]) {
  getMeetingRepository().saveTasks(tasks);
}

function loadStoredSpeakerProfiles(): SpeakerVoiceprintProfile[] {
  return getSpeakerRegistry().getProfiles();
}

function saveStoredSpeakerProfiles(profiles: SpeakerVoiceprintProfile[]) {
  getMeetingRepository().saveSpeakerProfiles(profiles);
}

function loadStoredVoiceprintConsent(): number | null {
  return getSpeakerRegistry().getConsentAt();
}

function loadStoredAppearanceSettings(): UiAppearanceSettings {
  return getMeetingRepository().getAppearanceSettings() || { ...DEFAULT_APPEARANCE_SETTINGS };
}

function saveStoredAppearanceSettings(settings: UiAppearanceSettings) {
  getMeetingRepository().saveAppearanceSettings(settings);
}

function loadStoredVoiceprintSettings(): VoiceprintConfigSettings {
  return getMeetingRepository().getVoiceprintSettings() || { ...DEFAULT_VOICEPRINT_SETTINGS };
}

function saveStoredVoiceprintSettings(settings: VoiceprintConfigSettings) {
  getMeetingRepository().saveVoiceprintSettings(settings);
}

function saveStoredVoiceprintConsent(consentAt: number | null) {
  if (consentAt) {
    getSpeakerRegistry().grantConsent();
  } else {
    getMeetingRepository().saveVoiceprintConsent(0);
  }
}

// 本地存储的用户会话恢复（严格杜绝残留的 mock 假数据）
function loadStoredUser(): UserProfile | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = localStorage.getItem('tingxu_user_session');
    if (raw) {
      const user = JSON.parse(raw);
      if (user && user.token && !user.token.startsWith('mock_') && !user.token.startsWith('jwt_mock')) {
        return user;
      }
      localStorage.removeItem('tingxu_user_session');
    }
  } catch {
    // ignore
  }
  return null;
}

// 存储与录音自动清理配置持久化
function loadStoredStorageSettings(): StorageSettings {
  if (typeof window === 'undefined') return { ...DEFAULT_STORAGE_SETTINGS };
  try {
    const raw = localStorage.getItem('tingxu_storage_settings');
    if (raw) {
      const parsed = JSON.parse(raw);
      if (typeof parsed?.autoCleanupDays === 'number') {
        return {
          autoCleanupDays: parsed.autoCleanupDays,
          lastCleanupAt: parsed.lastCleanupAt,
        };
      }
    }
  } catch (e) {
    console.warn('[MeetingStore] 读取存储清理配置失败:', e);
  }
  return { ...DEFAULT_STORAGE_SETTINGS };
}

function saveStoredStorageSettings(settings: StorageSettings) {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem('tingxu_storage_settings', JSON.stringify(settings));
  } catch (e) {
    console.warn('[MeetingStore] 持久化存储清理配置失败:', e);
  }
}

// 第三方会议软件启动检测与常驻悬浮挂件配置持久化
export function loadStoredDetectionSettings(): MeetingDetectionSettings {
  if (typeof window === 'undefined') return { ...DEFAULT_DETECTION_SETTINGS };
  try {
    const raw = localStorage.getItem('tingxu_meeting_detection_settings');
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        return {
          enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : DEFAULT_DETECTION_SETTINGS.enabled,
          floatingWidget: typeof parsed.floatingWidget === 'boolean' ? parsed.floatingWidget : DEFAULT_DETECTION_SETTINGS.floatingWidget,
          autoStopOnSilence:
            typeof parsed.autoStopOnSilence === 'boolean'
              ? parsed.autoStopOnSilence
              : DEFAULT_DETECTION_SETTINGS.autoStopOnSilence,
          autoStopSilenceMinutes: normalizeAutoStopSilenceMinutes(parsed.autoStopSilenceMinutes),
        };
      }
    }
  } catch (e) {
    console.warn('[MeetingStore] 读取第三方会议感知配置失败:', e);
  }
  return { ...DEFAULT_DETECTION_SETTINGS };
}

function saveStoredDetectionSettings(settings: MeetingDetectionSettings) {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem('tingxu_meeting_detection_settings', JSON.stringify(settings));
  } catch (e) {
    console.warn('[MeetingStore] 持久化第三方会议感知配置失败:', e);
  }
}

function loadStoredByokSettings(): ByokSettings {
  const stored = getMeetingRepository().getByokSettings();
  if (!stored) return { ...DEFAULT_BYOK_SETTINGS };
  return { ...DEFAULT_BYOK_SETTINGS, ...stored };
}

function saveStoredByokSettings(settings: ByokSettings) {
  getMeetingRepository().saveByokSettings(settings);
}

function loadStoredLiveInsightSettings(): LiveInsightSettings {
  return getMeetingRepository().getLiveInsightSettings() || { ...DEFAULT_LIVE_INSIGHT_SETTINGS };
}

function saveStoredLiveInsightSettings(settings: LiveInsightSettings) {
  getMeetingRepository().saveLiveInsightSettings(settings);
}

const initialMeetingState = {
  status: 'IDLE' as MeetingStatus,
  asrSessionDrain: null,
  audioDeviceStop: null,
  isDrainingAsr: false,
  asrDrainWarning: null,
  micStatus: 'idle' as 'idle' | 'recording' | 'denied' | 'error',
  micError: '',
  asrStatus: 'disconnected' as 'disconnected' | 'connecting' | 'connected' | 'error',
  asrError: '',
  rmsLevel: 0,
  interimText: '',
  interimParts: { stable: '', unstable: '' },
  isExtractingInsights: false,
  insightError: null as string | null,
  isSystemAudioActive: false,
  systemAudioStatus: 'idle' as 'idle' | 'active' | 'denied' | 'error',
  systemAudioError: '',
  selectedMicId: '',
  auxDeviceId: '',
  captureMode: 'speaker_meeting' as 'speaker_meeting' | 'mic_only',
  availableMics: [] as Array<{ deviceId: string; label: string }>,
  audioAcousticMode: 'high_fidelity' as 'high_fidelity' | 'speaker_aec',
  meetingId: null as string | null,
  title: '未命名会议',
  isTitleManuallyEdited: false,
  elapsedSeconds: 0,
  transcripts: [] as TranscriptSegment[],
  insights: [] as InsightCard[],
  highlightedTranscriptId: null as string | null,
  activeWindow: 'workbench' as const,
  currentRoute: 'home' as NavRoute,
  currentUser: loadStoredUser(),
  isLoginModalOpen: false,
  quotaMinutes: 0,
  totalQuotaMinutes: 60,
  initialQuotaSeconds: 0,
  tasks: loadStoredTasks(),
  historyMeetings: loadStoredHistoryMeetings(),
  activeSummaryMeeting: null as HistoryMeeting | null,
  activeTargetSegmentId: null as string | null,
  speakerNames: {} as Record<string, string>,
  speakerProfiles: loadStoredSpeakerProfiles(),
  voiceprintConsentAt: loadStoredVoiceprintConsent(),
  isGeneratingSummary: false,
  gatewayUrl: 'http://localhost:3201',
  byokSettings: loadStoredByokSettings(),
  liveInsightSettings: loadStoredLiveInsightSettings(),
  aiCost: null as MeetingAiCost | null,
  referenceDocs: [] as MeetingReferenceDoc[],
  appearanceSettings: loadStoredAppearanceSettings(),
  voiceprintSettings: loadStoredVoiceprintSettings(),
  storageSettings: loadStoredStorageSettings(),
  storageUsage: { totalBytes: 0, recordingCount: 0 },
  isStorageLoading: false,
  detectedMeetingApp: null as DetectedMeetingApp | null,
  meetingDetectionSettings: loadStoredDetectionSettings(),
  dismissedMeetingAppUntil: {} as Record<string, number>,
  autoStopState: { ...INITIAL_AUTO_STOP_STATE } as AutoStopState,
};

export const useMeetingStore = create<MeetingState>((set, get) => ({
  ...initialMeetingState,

  setGatewayUrl: (url: string) => {
    set({ gatewayUrl: url });
  },

  updateByokSettings: (partial: Partial<ByokSettings>) => {
    const next = { ...get().byokSettings, ...partial };
    set({ byokSettings: next });
    saveStoredByokSettings(next);
  },

  resetByokSettings: () => {
    const next = { ...DEFAULT_BYOK_SETTINGS };
    set({ byokSettings: next });
    saveStoredByokSettings(next);
  },

  updateLiveInsightSettings: (partial: Partial<LiveInsightSettings>) => {
    const next = { ...get().liveInsightSettings, ...partial };
    set({ liveInsightSettings: next });
    saveStoredLiveInsightSettings(next);
  },

  resetLiveInsightSettings: () => {
    const next = { ...DEFAULT_LIVE_INSIGHT_SETTINGS };
    set({ liveInsightSettings: next });
    saveStoredLiveInsightSettings(next);
  },

  triggerManualInsight: async (): Promise<boolean> => {
    const { transcripts, isExtractingInsights, byokSettings, insights } = get();
    if (!transcripts || transcripts.length === 0) {
      return false;
    }
    if (isExtractingInsights) {
      return false;
    }

    set({ isExtractingInsights: true, insightError: null });

    try {
      const recentSegments = transcripts.slice(-25);
      const combinedText = recentSegments
        .map((s) => `${s.speaker}: ${s.text}`)
        .join('\n');

      const latestTopic = insights.length > 0 ? insights[insights.length - 1].title : undefined;
      const contextAnchors = recentSegments.slice(-5).map((s) => ({
        segmentId: s.id,
        quote: s.text.slice(0, 30),
      }));

      const res = await getByokLlmClient().extractLiveInsights(
        {
          newStableText: combinedText,
          currentTopicSummary: latestTopic,
          contextAnchors,
          referenceContext: formatReferenceDocsContext(get().referenceDocs),
        },
        byokSettings
      );

      if (res?.usage) {
        const activeId = get().meetingId || 'mtg_current';
        const costYuan = calculateDeepSeekTokenCostYuan(byokSettings.llmModel, res.usage);
        const totalTokens =
          res.usage.total_tokens ?? (res.usage.prompt_tokens || 0) + (res.usage.completion_tokens || 0);
        get().recordLocalAiUsage({
          meetingId: activeId,
          category: 'insights',
          costYuan,
          tokens: totalTokens,
        });
      }

      if (res && res.patch) {
        const { patch, topicId } = res;
        const evidence = patch.evidenceRefs?.[0];

        get().addInsight({
          id: topicId || `ins_manual_${Date.now()}`,
          type: patch.type || (res.action === 'ADD_TODO' ? 'action' : 'decision'),
          title: patch.title || '阶段关键洞察',
          content: patch.content || (patch.decisions ? patch.decisions.join('；') : patch.title),
          timestamp: recentSegments[recentSegments.length - 1]?.timestamp || '00:00:00',
          evidenceSegmentId: evidence?.segmentId || recentSegments[recentSegments.length - 1]?.id,
        });
        return true;
      }
      return false;
    } catch (e) {
      console.warn('[MeetingStore] 手动提炼洞察异常:', e);
      set({ insightError: (e as Error).message });
      return false;
    } finally {
      set({ isExtractingInsights: false });
    }
  },

  setCurrentRoute: (route: NavRoute) => {
    set({ currentRoute: route });
  },

  setIsLoginModalOpen: (open: boolean) => {
    set({ isLoginModalOpen: open });
  },

  loginUser: (user: UserProfile) => {
    if (get().currentUser?.userId !== user.userId) clearLocalMedia();
    if (typeof window !== 'undefined') {
      localStorage.setItem('tingxu_user_session', JSON.stringify(user));
    }
    set({ currentUser: user, isLoginModalOpen: false });
    get().refreshUserBalance();
    void get().refreshStorageUsage();
    void get().runAutoCleanupIfNeeded();
  },

  logoutUser: () => {
    if (get().status === 'RECORDING') void get().pauseMeeting();
    clearLocalMedia();
    if (typeof window !== 'undefined') {
      localStorage.removeItem('tingxu_user_session');
    }
    set({ currentUser: null, quotaMinutes: 0, activeSummaryMeeting: null });
  },

  setQuotaMinutes: (minutes: number) => {
    set({ quotaMinutes: minutes });
  },

  refreshUserBalance: async () => {
    const user = get().currentUser;
    if (!user) return;
    try {
      const res = await fetch(`http://localhost:3200/v1/billing/balance?userId=${encodeURIComponent(user.userId)}`, {
        headers: {
          Authorization: `Bearer ${user.token}`,
        },
      });
      if (res.ok) {
        const json = await res.json();
        if (json.code === 0 && json.data) {
          const availableMinutes = Math.floor((json.data.totalAvailableSeconds || 0) / 60);
          set({
            quotaMinutes: availableMinutes,
            totalQuotaMinutes: Math.max(60, availableMinutes),
          });
        }
      }
    } catch (e) {
      console.warn('[MeetingStore] 刷新时长余额失败:', (e as Error).message);
    }
    void get().refreshStorageUsage();
    void get().runAutoCleanupIfNeeded();
  },

  fetchMeetingAiCost: async (meetingId: string) => {
    if (!meetingId) return null;
    const stateBefore = get();
    const existingLocalCost =
      (stateBefore.meetingId === meetingId ? stateBefore.aiCost : undefined) ||
      stateBefore.historyMeetings.find((m) => m.id === meetingId)?.aiCost ||
      (stateBefore.activeSummaryMeeting?.id === meetingId ? stateBefore.activeSummaryMeeting.aiCost : undefined);
    const gatewayUrl = get().gatewayUrl || 'http://localhost:3201';
    try {
      const res = await fetch(`${gatewayUrl.replace(/\/$/, '')}/gateway/v1/billing/ai-usage?meetingId=${encodeURIComponent(meetingId)}`);
      if (res.ok) {
        const json = await res.json();
        if (json && json.code === 0 && json.data) {
          const incomingRecords = Number(json.data.recordsCount || 0);
          if (incomingRecords === 0 && existingLocalCost && existingLocalCost.recordsCount > 0) {
            return existingLocalCost;
          }
          const costData: MeetingAiCost = {
            totalCostYuan: Number(json.data.totalCostYuan || 0),
            totalTokens: Number(json.data.totalTokens || 0),
            audioSeconds: Number(json.data.totalAudioSeconds || 0),
            breakdown: json.data.breakdown || {
              asrCostYuan: 0,
              asrAudioSeconds: 0,
              insightsCostYuan: 0,
              insightsTokens: 0,
              summaryCostYuan: 0,
              summaryTokens: 0,
              chatCostYuan: 0,
              chatTokens: 0,
            },
            recordsCount: Number(json.data.recordsCount || 0),
            updatedAt: new Date().toISOString(),
          };

          set((state) => ({
            aiCost: state.meetingId === meetingId ? costData : state.aiCost,
            historyMeetings: state.historyMeetings.map((m) =>
              m.id === meetingId ? { ...m, aiCost: costData } : m
            ),
            activeSummaryMeeting:
              state.activeSummaryMeeting && state.activeSummaryMeeting.id === meetingId
                ? { ...state.activeSummaryMeeting, aiCost: costData }
                : state.activeSummaryMeeting,
          }));

          saveStoredHistoryMeetings(get().historyMeetings);
          return costData;
        }
      }
    } catch {
      // 离线容错降级
    }
    return null;
  },

  recordLocalAiUsage: (input: LocalAiUsageInput): MeetingAiCost => {
    const round6 = (n: number) => Math.round(n * 1_000_000) / 1_000_000;
    const state = get();
    const targetHistory = state.historyMeetings.find((m) => m.id === input.meetingId);
    const prevCost: MeetingAiCost =
      (state.meetingId === input.meetingId ? state.aiCost : targetHistory?.aiCost) || {
        totalCostYuan: 0,
        totalTokens: 0,
        audioSeconds: 0,
        breakdown: {
          asrCostYuan: 0,
          asrAudioSeconds: 0,
          insightsCostYuan: 0,
          insightsTokens: 0,
          summaryCostYuan: 0,
          summaryTokens: 0,
          chatCostYuan: 0,
          chatTokens: 0,
          toolsCostYuan: 0,
          ocrPages: 0,
          ttsChars: 0,
          searchCalls: 0,
        },
        recordsCount: 0,
        updatedAt: new Date().toISOString(),
      };

    const prevBd = prevCost.breakdown;
    const addTokens = Math.max(0, input.tokens || 0);
    const addAudioSec = Math.max(0, input.audioSeconds || 0);
    const addCost = Math.max(0, input.costYuan || 0);

    const nextBreakdown = {
      asrCostYuan: round6(prevBd.asrCostYuan + (input.category === 'asr' ? addCost : 0)),
      asrAudioSeconds: round6(prevBd.asrAudioSeconds + (input.category === 'asr' ? addAudioSec : 0)),
      insightsCostYuan: round6(prevBd.insightsCostYuan + (input.category === 'insights' ? addCost : 0)),
      insightsTokens: prevBd.insightsTokens + (input.category === 'insights' ? addTokens : 0),
      summaryCostYuan: round6(prevBd.summaryCostYuan + (input.category === 'summary' ? addCost : 0)),
      summaryTokens: prevBd.summaryTokens + (input.category === 'summary' ? addTokens : 0),
      chatCostYuan: round6(prevBd.chatCostYuan + (input.category === 'chat' ? addCost : 0)),
      chatTokens: prevBd.chatTokens + (input.category === 'chat' ? addTokens : 0),
      toolsCostYuan: round6((prevBd.toolsCostYuan || 0) + (input.category === 'tools' ? addCost : 0)),
      ocrPages: (prevBd.ocrPages || 0) + Math.max(0, input.ocrPages || 0),
      ttsChars: (prevBd.ttsChars || 0) + Math.max(0, input.ttsChars || 0),
      searchCalls: (prevBd.searchCalls || 0) + Math.max(0, input.searchCalls || 0),
    };

    const nextCost: MeetingAiCost = {
      totalCostYuan: round6(prevCost.totalCostYuan + addCost),
      totalTokens: prevCost.totalTokens + addTokens,
      audioSeconds: round6(prevCost.audioSeconds + addAudioSec),
      breakdown: nextBreakdown,
      recordsCount: prevCost.recordsCount + 1,
      updatedAt: new Date().toISOString(),
    };

    const updatedHistory = state.historyMeetings.map((m) =>
      m.id === input.meetingId ? { ...m, aiCost: nextCost } : m
    );
    if (updatedHistory !== state.historyMeetings && targetHistory) {
      saveStoredHistoryMeetings(updatedHistory);
    }

    set({
      aiCost: state.meetingId === input.meetingId || (!state.meetingId && !targetHistory) ? nextCost : state.aiCost,
      historyMeetings: updatedHistory,
      activeSummaryMeeting:
        state.activeSummaryMeeting && state.activeSummaryMeeting.id === input.meetingId
          ? { ...state.activeSummaryMeeting, aiCost: nextCost }
          : state.activeSummaryMeeting,
    });

    return nextCost;
  },

  addMeetingReferenceDoc: (meetingId: string, doc: MeetingReferenceDoc) => {
    set((state) => {
      const isInHistory = state.historyMeetings.some((m) => m.id === meetingId);
      const isCurrent = state.meetingId === meetingId || (!state.meetingId && !isInHistory);
      const nextDocs = isCurrent ? [...state.referenceDocs, doc] : state.referenceDocs;
      const updatedHistory = state.historyMeetings.map((m) =>
        m.id === meetingId ? { ...m, referenceDocs: [...(m.referenceDocs || []), doc] } : m
      );
      if (isInHistory) {
        saveStoredHistoryMeetings(updatedHistory);
      }
      return {
        referenceDocs: nextDocs,
        historyMeetings: updatedHistory,
        activeSummaryMeeting:
          state.activeSummaryMeeting && state.activeSummaryMeeting.id === meetingId
            ? {
                ...state.activeSummaryMeeting,
                referenceDocs: [...(state.activeSummaryMeeting.referenceDocs || []), doc],
              }
            : state.activeSummaryMeeting,
      };
    });
  },

  refreshStorageUsage: async () => {
    set({ isStorageLoading: true });
    try {
      const token = get().currentUser?.token;
      const standalone = (get().byokSettings?.mode ?? 'standalone') === 'standalone';
      const usage = await getRecordingStorageUsage(token, { standalone });
      set({ storageUsage: usage });
    } finally {
      set({ isStorageLoading: false });
    }
  },

  updateStorageSettings: (settings: Partial<StorageSettings>) => {
    const updated = { ...get().storageSettings, ...settings };
    saveStoredStorageSettings(updated);
    set({ storageSettings: updated });
    if (typeof updated.autoCleanupDays === 'number' && updated.autoCleanupDays > 0) {
      void get().runAutoCleanupIfNeeded();
    }
  },

  cleanupRecordings: async (options?: { olderThanDays?: number; targetIds?: string[] }) => {
    const token = get().currentUser?.token;
    const standalone = (get().byokSettings?.mode ?? 'standalone') === 'standalone';
    const olderThanSecs = options?.olderThanDays ? options.olderThanDays * 86400 : undefined;
    const res = await pruneLocalRecordings({
      token,
      standalone,
      olderThanSecs,
      targetIds: options?.targetIds,
    });
    if (res.deletedIds && res.deletedIds.length > 0) {
      const deletedSet = new Set(res.deletedIds);
      const newHistory = get().historyMeetings.map((m) => {
        if (m.recording && deletedSet.has(m.recording.id)) {
          return {
            ...m,
            recording: undefined,
            recordingWarning: '本地录音已清理释放空间，会议文字纪要完整保留',
          };
        }
        return m;
      });
      saveStoredHistoryMeetings(newHistory);
      const active = get().activeSummaryMeeting;
      const newActive = active && active.recording && deletedSet.has(active.recording.id)
        ? { ...active, recording: undefined, recordingWarning: '本地录音已清理释放空间，会议文字纪要完整保留' }
        : active;
      set({ historyMeetings: newHistory, activeSummaryMeeting: newActive });
    }
    void get().refreshStorageUsage();
    return res;
  },

  runAutoCleanupIfNeeded: async () => {
    const days = get().storageSettings.autoCleanupDays;
    if (!days || days <= 0) return;
    const now = Date.now();
    await get().cleanupRecordings({ olderThanDays: days });
    const updated = { ...get().storageSettings, lastCleanupAt: now };
    saveStoredStorageSettings(updated);
    set({ storageSettings: updated });
  },

  createTask: (input) => {
    const now = new Date().toISOString().slice(0, 10);
    const id = `task_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const status: TaskStatus = 'todo';
    const newTask: TaskItem = {
      id,
      title: input.title.trim(),
      meetingId: input.meetingId,
      meetingTitle: input.meetingTitle || '独立待办任务',
      assignee: input.assignee?.trim() || '待确认',
      completed: false,
      status,
      priority: input.priority || 'medium',
      dueDate: input.dueDate,
      description: input.description,
      createdAt: now,
      updatedAt: now,
      evidenceSegmentId: input.evidenceSegmentId,
    };
    const newTasks = [newTask, ...get().tasks];
    saveStoredTasks(newTasks);
    set({ tasks: newTasks });
    return newTask;
  },

  updateTask: (id, patch) => {
    const now = new Date().toISOString().slice(0, 10);
    const newTasks = get().tasks.map((t) => {
      if (t.id !== id) return t;
      const updated: TaskItem = {
        ...t,
        ...patch,
        updatedAt: now,
      };
      if (patch.status) {
        updated.completed = patch.status === 'done';
      } else if (patch.completed !== undefined) {
        updated.status = patch.completed ? 'done' : (t.status === 'done' ? 'todo' : (t.status || 'todo'));
      }
      return updated;
    });
    saveStoredTasks(newTasks);
    set({ tasks: newTasks });
  },

  deleteTask: (id) => {
    const newTasks = get().tasks.filter((t) => t.id !== id);
    saveStoredTasks(newTasks);

    // 如果该任务关联了某个历史会议中的 action，同步解绑 isConfirmed
    const historyMeetings = get().historyMeetings.map((m) => {
      if (!m.structuredSummary?.actions) return m;
      let changed = false;
      const actions = m.structuredSummary.actions.map((a) => {
        if (a.taskId === id) {
          changed = true;
          return { ...a, isConfirmed: false, taskId: undefined };
        }
        return a;
      });
      return changed ? { ...m, structuredSummary: { ...m.structuredSummary, actions } } : m;
    });
    saveStoredHistoryMeetings(historyMeetings);

    let activeSummaryMeeting = get().activeSummaryMeeting;
    if (activeSummaryMeeting?.structuredSummary?.actions) {
      const actions = activeSummaryMeeting.structuredSummary.actions.map((a) => {
        if (a.taskId === id) {
          return { ...a, isConfirmed: false, taskId: undefined };
        }
        return a;
      });
      activeSummaryMeeting = {
        ...activeSummaryMeeting,
        structuredSummary: { ...activeSummaryMeeting.structuredSummary, actions },
      };
    }

    set({ tasks: newTasks, historyMeetings, activeSummaryMeeting });
  },

  setTaskStatus: (id, status) => {
    get().updateTask(id, { status, completed: status === 'done' });
  },

  batchSetTaskStatus: (ids, status) => {
    if (!ids || ids.length === 0) return;
    const targetSet = new Set(ids);
    const now = new Date().toISOString().slice(0, 10);
    const newTasks = get().tasks.map((t) => {
      if (!targetSet.has(t.id)) return t;
      return {
        ...t,
        status,
        completed: status === 'done',
        updatedAt: now,
      };
    });
    saveStoredTasks(newTasks);
    set({ tasks: newTasks });
  },

  batchDeleteTasks: (ids) => {
    if (!ids || ids.length === 0) return;
    const deleteSet = new Set(ids);
    const newTasks = get().tasks.filter((t) => !deleteSet.has(t.id));
    saveStoredTasks(newTasks);

    // 同步历史会议解除关联
    const historyMeetings = get().historyMeetings.map((m) => {
      if (!m.structuredSummary?.actions) return m;
      let changed = false;
      const actions = m.structuredSummary.actions.map((a) => {
        if (a.taskId && deleteSet.has(a.taskId)) {
          changed = true;
          return { ...a, isConfirmed: false, taskId: undefined };
        }
        return a;
      });
      return changed ? { ...m, structuredSummary: { ...m.structuredSummary, actions } } : m;
    });
    saveStoredHistoryMeetings(historyMeetings);

    let activeSummaryMeeting = get().activeSummaryMeeting;
    if (activeSummaryMeeting?.structuredSummary?.actions) {
      const actions = activeSummaryMeeting.structuredSummary.actions.map((a) => {
        if (a.taskId && deleteSet.has(a.taskId)) {
          return { ...a, isConfirmed: false, taskId: undefined };
        }
        return a;
      });
      activeSummaryMeeting = {
        ...activeSummaryMeeting,
        structuredSummary: { ...activeSummaryMeeting.structuredSummary, actions },
      };
    }

    set({ tasks: newTasks, historyMeetings, activeSummaryMeeting });
  },

  toggleTask: (id: string) => {
    const target = get().tasks.find((t) => t.id === id);
    if (!target) return;
    const nextCompleted = !target.completed;
    const nextStatus: TaskStatus = nextCompleted ? 'done' : 'todo';
    get().updateTask(id, { completed: nextCompleted, status: nextStatus });
  },

  clearCompletedTasks: () => {
    const completedTaskIds = new Set(get().tasks.filter((t) => t.completed || t.status === 'done').map((t) => t.id));
    const newTasks = get().tasks.filter((t) => !completedTaskIds.has(t.id));
    saveStoredTasks(newTasks);

    // 同步历史会议解除关联
    const historyMeetings = get().historyMeetings.map((m) => {
      if (!m.structuredSummary?.actions) return m;
      let changed = false;
      const actions = m.structuredSummary.actions.map((a) => {
        if (a.taskId && completedTaskIds.has(a.taskId)) {
          changed = true;
          return { ...a, isConfirmed: false, taskId: undefined };
        }
        return a;
      });
      return changed ? { ...m, structuredSummary: { ...m.structuredSummary, actions } } : m;
    });
    saveStoredHistoryMeetings(historyMeetings);

    let activeSummaryMeeting = get().activeSummaryMeeting;
    if (activeSummaryMeeting?.structuredSummary?.actions) {
      const actions = activeSummaryMeeting.structuredSummary.actions.map((a) => {
        if (a.taskId && completedTaskIds.has(a.taskId)) {
          return { ...a, isConfirmed: false, taskId: undefined };
        }
        return a;
      });
      activeSummaryMeeting = {
        ...activeSummaryMeeting,
        structuredSummary: { ...activeSummaryMeeting.structuredSummary, actions },
      };
    }

    set({ tasks: newTasks, historyMeetings, activeSummaryMeeting });
  },

  confirmActionToTask: (meetingId, actionIndex) => {
    const meeting = get().historyMeetings.find((m) => m.id === meetingId) || get().activeSummaryMeeting;
    if (!meeting) return null;
    const actions = meeting.structuredSummary?.actions || [];
    const action = actions[actionIndex];
    if (!action) return null;

    // 若已确认过且任务存在，直接返回
    if (action.isConfirmed && action.taskId) {
      const existing = get().tasks.find((t) => t.id === action.taskId);
      if (existing) return existing;
    }

    const newTask = get().createTask({
      title: action.title,
      meetingId: meeting.id,
      meetingTitle: meeting.title,
      assignee: action.assignee || '待确认',
      priority: 'medium',
      dueDate: action.dueDate,
      description: action.content || ('evidenceQuote' in action ? (action as any).evidenceQuote : undefined),
      evidenceSegmentId: action.evidenceSegmentId,
    });

    // 更新 meeting 中的 action 状态
    const updatedActions = actions.map((a, idx) =>
      idx === actionIndex ? { ...a, isConfirmed: true, taskId: newTask.id } : a
    );

    const updatedHistoryMeetings = get().historyMeetings.map((m) =>
      m.id === meeting.id
        ? {
            ...m,
            structuredSummary: m.structuredSummary
              ? { ...m.structuredSummary, actions: updatedActions }
              : undefined,
          }
        : m
    );
    saveStoredHistoryMeetings(updatedHistoryMeetings);

    let updatedActiveSummary = get().activeSummaryMeeting;
    if (updatedActiveSummary && updatedActiveSummary.id === meeting.id) {
      updatedActiveSummary = {
        ...updatedActiveSummary,
        structuredSummary: updatedActiveSummary.structuredSummary
          ? { ...updatedActiveSummary.structuredSummary, actions: updatedActions }
          : undefined,
      };
    }

    set({
      historyMeetings: updatedHistoryMeetings,
      activeSummaryMeeting: updatedActiveSummary,
    });

    return newTask;
  },

  batchConfirmActionsToTasks: (meetingId) => {
    const meeting = get().historyMeetings.find((m) => m.id === meetingId) || get().activeSummaryMeeting;
    if (!meeting) return [];
    const actions = meeting.structuredSummary?.actions || [];
    const createdTasks: TaskItem[] = [];

    const updatedActions = actions.map((a) => {
      if (a.isConfirmed && a.taskId) {
        const existing = get().tasks.find((t) => t.id === a.taskId);
        if (existing) {
          createdTasks.push(existing);
          return a;
        }
      }
      const task = get().createTask({
        title: a.title,
        meetingId: meeting.id,
        meetingTitle: meeting.title,
        assignee: a.assignee || '待确认',
        priority: 'medium',
        dueDate: a.dueDate,
        description: a.content,
        evidenceSegmentId: a.evidenceSegmentId,
      });
      createdTasks.push(task);
      return { ...a, isConfirmed: true, taskId: task.id };
    });

    const updatedHistoryMeetings = get().historyMeetings.map((m) =>
      m.id === meeting.id
        ? {
            ...m,
            structuredSummary: m.structuredSummary
              ? { ...m.structuredSummary, actions: updatedActions }
              : undefined,
          }
        : m
    );
    saveStoredHistoryMeetings(updatedHistoryMeetings);

    let updatedActiveSummary = get().activeSummaryMeeting;
    if (updatedActiveSummary && updatedActiveSummary.id === meeting.id) {
      updatedActiveSummary = {
        ...updatedActiveSummary,
        structuredSummary: updatedActiveSummary.structuredSummary
          ? { ...updatedActiveSummary.structuredSummary, actions: updatedActions }
          : undefined,
      };
    }

    set({
      historyMeetings: updatedHistoryMeetings,
      activeSummaryMeeting: updatedActiveSummary,
    });

    return createdTasks;
  },

  removeActionFromTask: (meetingId, actionIndex) => {
    const meeting = get().historyMeetings.find((m) => m.id === meetingId) || get().activeSummaryMeeting;
    if (!meeting) return;
    const actions = meeting.structuredSummary?.actions || [];
    const action = actions[actionIndex];
    if (!action) return;

    if (action.taskId) {
      get().deleteTask(action.taskId);
    } else {
      const updatedActions = actions.map((a, idx) =>
        idx === actionIndex ? { ...a, isConfirmed: false, taskId: undefined } : a
      );
      const updatedHistoryMeetings = get().historyMeetings.map((m) =>
        m.id === meeting.id
          ? {
              ...m,
              structuredSummary: m.structuredSummary
                ? { ...m.structuredSummary, actions: updatedActions }
                : undefined,
            }
          : m
      );
      saveStoredHistoryMeetings(updatedHistoryMeetings);
      set({ historyMeetings: updatedHistoryMeetings });
    }
  },

  startMeeting: (title = '新会议讨论') => {
    if (get().isDrainingAsr || get().isGeneratingSummary || get().audioDeviceStop) return;
    const currentQuota = get().quotaMinutes || 0;
    const initialSec = currentQuota * 60;
    set({
      status: 'RECORDING',
      asrSessionDrain: null,
      asrDrainWarning: null,
      meetingId: `mtg_${Date.now()}`,
      title,
      isTitleManuallyEdited: false,
      elapsedSeconds: 0,
      initialQuotaSeconds: initialSec,
      transcripts: [],
      insights: [],
      aiCost: get().status === 'IDLE' ? get().aiCost : null,
      referenceDocs: get().status === 'IDLE' ? get().referenceDocs : [],
      insightError: null,
      speakerNames: {},
      highlightedTranscriptId: null,
      currentRoute: 'record',
      autoStopState: { ...INITIAL_AUTO_STOP_STATE },
    });
  },

  pauseMeeting: async () => {
    const { status, meetingId, asrSessionDrain, isDrainingAsr, autoStopState } = get();
    if (status !== 'RECORDING' || isDrainingAsr) return;
    set({
      status: 'PAUSED',
      isDrainingAsr: Boolean(asrSessionDrain),
      autoStopState: {
        ...autoStopState,
        phase: 'idle',
        silenceElapsedMs: 0,
        countdownRemainingSeconds: null,
        triggerReason: null,
      },
    });
    if (!asrSessionDrain) return;
    let outcome: 'complete' | 'timeout' | 'error' = 'error';
    try { outcome = await asrSessionDrain(); } catch { /* 失败不升级草稿 */ }
    if (get().meetingId !== meetingId) return;
    set({ isDrainingAsr: false, asrDrainWarning: outcome === 'complete' ? null : '部分内容未定稿，请核对最后一句' });
  },

  resumeMeeting: () => {
    if (get().status === 'PAUSED' && !get().isDrainingAsr && !get().isGeneratingSummary && !get().audioDeviceStop) {
      set({ status: 'RECORDING' });
    }
  },

  setActiveSummaryMeeting: (meeting: HistoryMeeting | null, targetSegmentId?: string) => {
    set({
      activeSummaryMeeting: meeting,
      activeTargetSegmentId: targetSegmentId || null,
      currentRoute: meeting ? 'summary' : 'home',
    });
  },

  renameSpeaker: (speakerIdOrOldName: string, newName: string) => {
    if (!speakerIdOrOldName || !newName || speakerIdOrOldName.trim() === newName.trim()) return;
    const targetKey = speakerIdOrOldName.trim();
    const cleanNew = newName.trim();

    set((state) => {
      // 查找与 targetKey 关联的旧显示名及 speakerId
      const matchedSpeakerIds = new Set<string>();
      const matchedOldNames = new Set<string>();

      for (const seg of state.transcripts) {
        if (seg.speakerId === targetKey || seg.speaker === targetKey) {
          if (seg.speakerId) matchedSpeakerIds.add(seg.speakerId);
          if (seg.speaker) matchedOldNames.add(seg.speaker);
        }
      }
      if (targetKey.startsWith('spk_')) {
        matchedSpeakerIds.add(targetKey);
      } else {
        matchedOldNames.add(targetKey);
      }

      const matchesSegment = (t: TranscriptSegment): boolean => {
        if (t.speakerId && matchedSpeakerIds.has(t.speakerId)) return true;
        if (!t.speakerId && t.speaker === targetKey) return true;
        if (t.speaker === targetKey && matchedSpeakerIds.size === 0) return true;
        return false;
      };

      const updatedTranscripts = state.transcripts.map((t) =>
        matchesSegment(t)
          ? {
              ...t,
              speaker: cleanNew,
              speakerManuallyNamed: true,
              tentativeProfileId: null,
              tentativeProfileName: null,
            }
          : t
      );

      const nextSpeakerNames = { ...state.speakerNames };
      matchedSpeakerIds.forEach((id) => {
        nextSpeakerNames[id] = cleanNew;
      });

      const updateMeeting = (m: HistoryMeeting): HistoryMeeting => {
        const meetingOldNames = new Set<string>(matchedOldNames);
        (m.transcripts || []).forEach((t) => {
          if (matchesSegment(t) && t.speaker) {
            meetingOldNames.add(t.speaker);
          }
        });
        const newTranscripts = (m.transcripts || []).map((t) =>
          matchesSegment(t) || meetingOldNames.has(t.speaker) ? { ...t, speaker: cleanNew } : t
        );
        const newSpeakers = Array.from(
          new Set(
            (m.speakers || []).map((s) => (meetingOldNames.has(s) || s === targetKey ? cleanNew : s))
          )
        );
        return {
          ...m,
          speakers: newSpeakers,
          transcripts: newTranscripts,
        };
      };

      const updatedHistory = state.historyMeetings.map((m) => updateMeeting(m));
      const updatedActive = state.activeSummaryMeeting ? updateMeeting(state.activeSummaryMeeting) : null;
      saveStoredHistoryMeetings(updatedHistory);

      return {
        transcripts: updatedTranscripts,
        speakerNames: nextSpeakerNames,
        historyMeetings: updatedHistory,
        activeSummaryMeeting: updatedActive,
      };
    });
  },

  setIsGeneratingSummary: (generating: boolean) => {
    set({ isGeneratingSummary: generating });
  },

  updateMeetingTitle: (newTitle: string) => {
    set({ title: newTitle, isTitleManuallyEdited: true });
  },

  endMeeting: async () => {
    if (get().isGeneratingSummary || get().isDrainingAsr || get().status === 'ENDED') return;
    const currentMeetingId = get().meetingId;
    const drain = get().asrSessionDrain;
    set({ isGeneratingSummary: true, status: 'PAUSED', isDrainingAsr: Boolean(drain) });
    if (drain) {
      let outcome: 'complete' | 'timeout' | 'error' = 'error';
      try { outcome = await drain(); } catch { /* 仍归档已定稿内容 */ }
      if (get().meetingId !== currentMeetingId) return;
      set({ isDrainingAsr: false, asrDrainWarning: outcome === 'complete' ? null : '部分内容未定稿，请核对最后一句' });
    }
    const localAudio = currentMeetingId ? await finishLocalRecording(currentMeetingId) : {};
    // 在排空之后取快照，尾句不会被旧数组漏掉；等待期间计时已经冻结。
    const { meetingId, title, elapsedSeconds, insights, transcripts, historyMeetings, gatewayUrl } = get();
    if (!meetingId || (elapsedSeconds < 3 && transcripts.length === 0 && !localAudio.recording)) {
      set((state) => ({
        status: 'ENDED',
        currentRoute: 'home',
        isGeneratingSummary: false,
        autoStopState: {
          ...state.autoStopState,
          phase: 'idle',
          silenceElapsedMs: 0,
          countdownRemainingSeconds: null,
          triggerReason: null,
        },
      }));
      return;
    }

    let finalTitle = title;
    let structuredSummary: any = undefined;
    const finalInsights = [...insights];

    // 格式化当前日期时间作为后缀 (YYYY-MM-DD HH:mm)
    const now = new Date();
    const timeSuffix = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

    // 若有逐字稿，调用本地 BYOK 直连大模型或 AI Gateway 执行全场高精总结与标题提炼
    if (transcripts.length > 0) {
      try {
        const { byokSettings } = get();
        const isStandaloneConfigured =
          byokSettings.mode === 'standalone' &&
          (Boolean(byokSettings.llmApiKey.trim()) || byokSettings.llmProvider === 'ollama');

        if (isStandaloneConfigured) {
          const directSummary = await getByokLlmClient().generateMeetingSummary(
            {
              meetingId,
              transcripts: transcripts.map((t) => ({
                segmentId: t.id,
                speaker: t.speaker,
                text: t.text,
              })),
              referenceContext: formatReferenceDocsContext(get().referenceDocs),
            },
            byokSettings
          );
          if (directSummary) {
            structuredSummary = directSummary;
            if (directSummary._usage) {
              const summaryModel = byokSettings.summaryModel || byokSettings.llmModel;
              const costYuan = calculateDeepSeekTokenCostYuan(summaryModel, directSummary._usage);
              const tokens =
                directSummary._usage.total_tokens ??
                (directSummary._usage.prompt_tokens || 0) + (directSummary._usage.completion_tokens || 0);
              get().recordLocalAiUsage({
                meetingId,
                category: 'summary',
                costYuan,
                tokens,
              });
            }
          }
        } else {
          const res = await fetch(`${gatewayUrl}/gateway/v1/meeting-summary`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              meetingId,
              transcripts: transcripts.map((t) => ({
                segmentId: t.id,
                speaker: t.speaker,
                text: t.text,
              })),
            }),
          });

          if (res.ok) {
            const json = await res.json();
            if (json.code === 0 && json.data) {
              structuredSummary = json.data;
            }
          }
        }

            // 1. 自动生成标题：结合对话提炼的主题 + 日期时间
            if (structuredSummary?.suggestedTitle) {
              const cleanSuggested = structuredSummary.suggestedTitle.trim();
              const isDefaultTitle =
                !title ||
                title === '新会议讨论' ||
                title.startsWith('会议记录') ||
                title.startsWith('新会议') ||
                title.startsWith('未命名') ||
                title.endsWith(' 讨论') ||
                title.includes('Teams 讨论') ||
                title.includes('腾讯会议 讨论') ||
                title.includes('Zoom 讨论') ||
                title.includes('飞书 讨论');
              if (isDefaultTitle) {
                finalTitle = `${cleanSuggested} ${timeSuffix}`;
              } else if (!title.includes(timeSuffix)) {
                finalTitle = `${title} ${timeSuffix}`;
              }
            }

            // 2. 将提炼出的结论、待办、风险、事实注入最终洞察卡片列表
            if (structuredSummary) {
              const nowFormatted = new Date().toLocaleTimeString('zh-CN', { hour12: false });
              
              structuredSummary.decisions?.forEach((d: any, idx: number) => {
                if (!finalInsights.some((i) => i.title === d.title || i.content === d.content)) {
                  finalInsights.push({
                    id: `sum_dec_${Date.now()}_${idx}`,
                    type: 'decision',
                    title: d.title,
                    content: d.content,
                    timestamp: nowFormatted,
                    evidenceSegmentId: d.evidenceSegmentId || transcripts[0]?.id || '',
                    isConfirmed: false,
                    isEdited: false,
                  });
                }
              });

              structuredSummary.actions?.forEach((a: any, idx: number) => {
                if (!finalInsights.some((i) => i.title === a.title || i.content.includes(a.title))) {
                  finalInsights.push({
                    id: `sum_act_${Date.now()}_${idx}`,
                    type: 'action',
                    title: `待办：${a.title}`,
                    content: a.assignee ? `负责人: ${a.assignee}；${a.title}` : a.title,
                    timestamp: nowFormatted,
                    evidenceSegmentId: a.evidenceSegmentId || transcripts[0]?.id || '',
                    isConfirmed: false,
                    isEdited: false,
                  });
                }
              });

              structuredSummary.risks?.forEach((r: any, idx: number) => {
                if (!finalInsights.some((i) => i.title.includes(r.title))) {
                  finalInsights.push({
                    id: `sum_risk_${Date.now()}_${idx}`,
                    type: 'risk',
                    title: `风险：${r.title}`,
                    content: r.content,
                    timestamp: nowFormatted,
                    evidenceSegmentId: transcripts[0]?.id || '',
                    isConfirmed: false,
                    isEdited: false,
                  });
                }
              });

              structuredSummary.facts?.forEach((f: any, idx: number) => {
                if (!finalInsights.some((i) => i.title.includes(f.title))) {
                  finalInsights.push({
                    id: `sum_fact_${Date.now()}_${idx}`,
                    type: 'fact',
                    title: `事实：${f.title}`,
                    content: f.content,
                    timestamp: nowFormatted,
                    evidenceSegmentId: transcripts[0]?.id || '',
                    isConfirmed: false,
                    isEdited: false,
                  });
                }
              });
            }
      } catch (err) {
        console.warn('[EndMeeting] AI summary extraction failed, fallback to local insights:', err);
      }
    }

    // 若无大模型响应，兜底保障标题带日期时间
    if (!finalTitle.includes(timeSuffix)) {
      finalTitle = `${finalTitle} ${timeSuffix}`;
    }

    // 提炼发言人/参会人名单
    const derivedSpeakers = Array.from(
      new Set(transcripts.map((t) => t.speaker).filter(Boolean))
    );

    // 组装结构化历史会议
    const newHistory: HistoryMeeting = {
      id: meetingId,
      recording: localAudio.recording,
      recordingWarning: localAudio.warning,
      title: finalTitle,
      date: timeSuffix,
      durationSeconds: elapsedSeconds,
      summary: structuredSummary?.overview || (finalInsights.length
        ? finalInsights.map((i) => i.title).join('；')
        : '本场会议已圆满结束，本地逐字稿已原子加密归档。'),
      decisionsCount: finalInsights.filter((i) => i.type === 'decision').length,
      tasksCount: finalInsights.filter((i) => i.type === 'action').length,
      speakers: derivedSpeakers.length ? derivedSpeakers : ['本人麦克风'],
      templateId: structuredSummary?.templateId || 'drucker',
      structuredSummary,
      insights: finalInsights,
      transcripts: [...transcripts],
      aiCost: get().aiCost || undefined,
      referenceDocs: get().referenceDocs.length ? [...get().referenceDocs] : undefined,
    };

    // 过滤掉同 id 会议，杜绝重复写入
    // 注意：AI 萃取的待办建议仅保留在本次会议纪要的 actions 中（isConfirmed: false），
    // 待用户在会议总结中人工复核确认后才正式转入全局 tasks，避免无意义琐事污染任务中心。
    const cleanOldHistory = historyMeetings.filter((m) => m.id !== meetingId);
    const updatedHistory = [newHistory, ...cleanOldHistory];
    saveStoredHistoryMeetings(updatedHistory);

    set((state) => ({
      status: 'ENDED',
      title: finalTitle,
      insights: finalInsights,
      historyMeetings: updatedHistory,
      activeSummaryMeeting: newHistory, // 自动激活总结详情查看
      isGeneratingSummary: false,
      currentRoute: 'summary',
      autoStopState: {
        ...state.autoStopState,
        phase: 'idle',
        silenceElapsedMs: 0,
        countdownRemainingSeconds: null,
        triggerReason: null,
      },
    }));

    void get().refreshStorageUsage();
    void get().runAutoCleanupIfNeeded();

    // 真实向商业控制面结算扣减本次会议消耗的时长
    const currentUser = get().currentUser;
    if (currentUser && elapsedSeconds > 0) {
      try {
        await fetch('http://localhost:3200/v1/billing/deduct', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${currentUser.token}`,
          },
          body: JSON.stringify({
            userId: currentUser.userId,
            seconds: elapsedSeconds,
            meetingId: meetingId || undefined,
          }),
        });
      } catch (err) {
        console.warn('[MeetingStore] 扣减会议时长网络异常:', err);
      }
      get().refreshUserBalance();
    }
    void get().fetchMeetingAiCost(meetingId);
  },

  tickTimer: () => {
    if (get().status === 'RECORDING') {
      const nextElapsed = get().elapsedSeconds + 1;
      const initialSec = get().initialQuotaSeconds || (get().quotaMinutes * 60);
      const remainingSec = Math.max(0, initialSec - nextElapsed);
      const calculatedMinutes = Math.floor(remainingSec / 60);

      set({
        elapsedSeconds: nextElapsed,
        initialQuotaSeconds: initialSec,
        quotaMinutes: calculatedMinutes,
      });
    }
  },

  addTranscriptSegment: (segment: TranscriptSegment) => {
    set((state) => {
      if (state.transcripts.some(existing => existing.id === segment.id)) return state;
      const mappedSpeaker =
        (segment.speakerId && state.speakerNames[segment.speakerId]) || segment.speaker;
      const nextSpeakerNames =
        segment.speakerId && mappedSpeaker
          ? { ...state.speakerNames, [segment.speakerId]: mappedSpeaker }
          : state.speakerNames;
      return {
        speakerNames: nextSpeakerNames,
        transcripts: [...state.transcripts, { ...segment, speaker: mappedSpeaker }],
      };
    });
  },

  updateTranscriptSpeaker: (id, patch) => {
    set(state => ({
      transcripts: state.transcripts.map(segment => {
        if (segment.id !== id) return segment;
        const name = segment.speakerManuallyNamed ? segment.speaker :
          (patch.speakerId && state.speakerNames[patch.speakerId]) || patch.speaker;
        return { ...segment, ...patch, speaker: name };
      }),
    }));
  },

  updateTranscriptCorrection: (id: string, correctedText: string, rawText?: string) => {
    set(state => ({
      transcripts: state.transcripts.map(segment => {
        if (segment.id !== id) return segment;
        return {
          ...segment,
          text: correctedText,
          isCorrected: true,
          rawText: segment.rawText || rawText || segment.text,
        };
      }),
    }));
  },

  addInsight: (insight) => {
    set((state) => ({
      insights: [
        ...state.insights,
        {
          ...insight,
          isConfirmed: false,
          isEdited: false,
        },
      ],
    }));
  },

  applyInsightPatch: (patch: InsightPatch) => {
    set((state) => ({
      insights: patchApplier.apply(state.insights, patch),
    }));
  },

  confirmInsight: (id: string) => {
    set((state) => ({
      insights: state.insights.map((item) =>
        item.id === id ? { ...item, isConfirmed: true } : item
      ),
    }));
  },

  editInsight: (id: string, newContent: string) => {
    set((state) => ({
      insights: state.insights.map((item) =>
        item.id === id ? { ...item, content: newContent, isEdited: true } : item
      ),
    }));
  },

  proposeInsightRevision: (id: string, proposal: RevisionProposal) => {
    set((state) => ({
      insights: state.insights.map((item) => {
        if (item.id !== id) return item;

        // 核心铁律（Human Protection）：已确认或编辑过的卡片，严禁算法原地覆盖，只能挂载待复核修订
        if (item.isConfirmed || item.isEdited) {
          return {
            ...item,
            pendingRevision: proposal,
          };
        }

        // 未确认卡片，若直接更新则覆盖
        return {
          ...item,
          content: proposal.proposedText,
          timestamp: proposal.timestamp,
          evidenceSegmentId: proposal.evidenceSegmentId,
        };
      }),
    }));
  },

  keepCurrentInsightVersion: (id: string) => {
    set((state) => ({
      insights: state.insights.map((item) =>
        item.id === id ? { ...item, pendingRevision: undefined } : item
      ),
    }));
  },

  acceptInsightRevision: (id: string) => {
    set((state) => ({
      insights: state.insights.map((item) => {
        if (item.id === id && item.pendingRevision) {
          return {
            ...item,
            content: item.pendingRevision.proposedText,
            timestamp: item.pendingRevision.timestamp,
            evidenceSegmentId: item.pendingRevision.evidenceSegmentId,
            isEdited: true,
            pendingRevision: undefined,
          };
        }
        return item;
      }),
    }));
  },

  setHighlightedTranscriptId: (id: string | null) => {
    set({ highlightedTranscriptId: id });
  },

  setActiveWindow: (window: 'workbench' | 'floating-pill') => {
    set({ activeWindow: window });
  },

  toggleFloatingPill: (toFloating?: boolean) => {
    const current = get().activeWindow === 'floating-pill';
    const target = toFloating !== undefined ? toFloating : !current;
    set({ activeWindow: target ? 'floating-pill' : 'workbench' });
    if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
      import('@tauri-apps/api/core').then(({ invoke }) => {
        invoke('toggle_floating_mode', { toFloating: target }).catch(() => {});
      });
    }
  },

  setMicStatus: (status, error = '') => set({ micStatus: status, micError: error }),
  setAsrStatus: (status, error = '') => set({ asrStatus: status, asrError: error }),
  setRmsLevel: (rms) => set({ rmsLevel: rms }),
  setInterimText: (text, parts = { stable: '', unstable: '' }) => set({ interimText: text, interimParts: parts }),
  setIsExtractingInsights: (extracting) => set({ isExtractingInsights: extracting }),
  setIsSystemAudioActive: (active) => set({ isSystemAudioActive: active }),
  setSystemAudioStatus: (status, error = '') => set({ systemAudioStatus: status, systemAudioError: error }),
  setSelectedMicId: (micId) => set({ selectedMicId: micId }),
  setAuxDeviceId: (deviceId) => set({ auxDeviceId: deviceId }),
  setCaptureMode: (mode) => set({ captureMode: mode }),
  setAvailableMics: (mics) => set({ availableMics: mics }),
  setAudioAcousticMode: (mode) => set({ audioAcousticMode: mode }),

  resetMeeting: () => {
    set({
      status: 'IDLE',
      asrSessionDrain: null,
      isDrainingAsr: false,
      asrDrainWarning: null,
      isGeneratingSummary: false,
      meetingId: null,
      title: '未命名会议',
      elapsedSeconds: 0,
      transcripts: [],
      insights: [],
      aiCost: null,
      referenceDocs: [],
      insightError: null,
      speakerNames: {},
      highlightedTranscriptId: null,
      currentRoute: 'home',
      micStatus: 'idle',
      micError: '',
      asrStatus: 'disconnected',
      asrError: '',
      rmsLevel: 0,
      interimText: '',
      interimParts: { stable: '', unstable: '' },
      isExtractingInsights: false,
      isSystemAudioActive: false,
      systemAudioStatus: 'idle',
      systemAudioError: '',
      autoStopState: { ...INITIAL_AUTO_STOP_STATE },
    });
  },

  deleteHistoryMeeting: async (id: string) => {
    const media = get().historyMeetings.find(m => m.id === id)?.recording;
    const standalone = (get().byokSettings?.mode ?? 'standalone') === 'standalone';
    if (media) await deleteLocalMedia(media.id, get().currentUser?.token, { standalone });
    set((state) => {
      const newHistory = state.historyMeetings.filter((m) => m.id !== id);
      const newTasks = state.tasks.filter((t) => t.meetingId !== id);
      saveStoredHistoryMeetings(newHistory);
      saveStoredTasks(newTasks);
      return {
        historyMeetings: newHistory,
        tasks: newTasks,
        activeSummaryMeeting:
          state.activeSummaryMeeting?.id === id ? null : state.activeSummaryMeeting,
      };
    });
  },

  clearAllHistory: async () => {
    const standalone = (get().byokSettings?.mode ?? 'standalone') === 'standalone';
    for (const meeting of get().historyMeetings) {
      if (meeting.recording) await deleteLocalMedia(meeting.recording.id, get().currentUser?.token, { standalone });
    }
    saveStoredHistoryMeetings([]);
    saveStoredTasks([]);
    set({
      historyMeetings: [],
      tasks: [],
      activeSummaryMeeting: null,
    });
  },

  grantVoiceprintConsent: () => {
    const registry = getSpeakerRegistry();
    const now = registry.grantConsent();
    set({ voiceprintConsentAt: now });
    return now;
  },

  registerSpeakerProfile: (input: RegisterSpeakerProfileInput) => {
    const registry = getSpeakerRegistry();
    const accountId = get().currentUser?.userId || 'local_default';
    const saved = registry.registerProfile(input, accountId);
    if (saved) {
      set({
        voiceprintConsentAt: registry.getConsentAt(),
        speakerProfiles: registry.getProfiles(),
      });
    }
    return saved;
  },

  renameSpeakerProfile: (profileId: string, newName: string) => {
    const clean = newName.trim();
    if (!profileId || !clean) return;
    const registry = getSpeakerRegistry();
    const target = registry.getProfiles().find((p) => p.profileId === profileId);
    const oldName = target?.displayName;
    registry.renameProfile(profileId, clean);

    set((state) => {
      const nextProfiles = registry.getProfiles();
      const updatedTranscripts = state.transcripts.map((t) =>
        t.matchedProfileId === profileId || (oldName && t.speaker === oldName)
          ? { ...t, speaker: clean }
          : t
      );
      return {
        speakerProfiles: nextProfiles,
        transcripts: updatedTranscripts,
      };
    });
  },

  deleteSpeakerProfile: (profileId: string) => {
    if (!profileId) return;
    const registry = getSpeakerRegistry();
    registry.deleteProfile(profileId);
    set({ speakerProfiles: registry.getProfiles() });
  },

  clearSpeakerProfiles: () => {
    const registry = getSpeakerRegistry();
    registry.clearProfiles();
    saveStoredVoiceprintConsent(null);
    set({
      speakerProfiles: [],
      voiceprintConsentAt: null,
    });
  },

  markProfileMatched: (profileId: string) => {
    const now = Date.now();
    set((state) => {
      const nextProfiles = state.speakerProfiles.map((p) =>
        p.profileId === profileId ? { ...p, lastMatchedAt: now } : p
      );
      saveStoredSpeakerProfiles(nextProfiles);
      return { speakerProfiles: nextProfiles };
    });
  },

  dismissTentativeMatch: (speakerId: string, profileId: string) => {
    set((state) => ({
      transcripts: state.transcripts.map((t) =>
        t.speakerId === speakerId && t.tentativeProfileId === profileId
          ? { ...t, tentativeProfileId: null, tentativeProfileName: null }
          : t
      ),
    }));
  },

  setAppearanceSettings: (partial: Partial<UiAppearanceSettings>) => {
    const next = { ...get().appearanceSettings, ...partial };
    saveStoredAppearanceSettings(next);
    set({ appearanceSettings: next });
  },

  resetAppearanceSettings: () => {
    saveStoredAppearanceSettings({ ...DEFAULT_APPEARANCE_SETTINGS });
    set({ appearanceSettings: { ...DEFAULT_APPEARANCE_SETTINGS } });
  },

  setVoiceprintPresetMode: (mode: VoiceprintPresetMode) => {
    let nextSettings: VoiceprintConfigSettings;
    if (mode === 'custom') {
      nextSettings = { ...get().voiceprintSettings, presetMode: 'custom' };
    } else {
      const config = VOICEPRINT_PRESET_CONFIGS[mode];
      nextSettings = {
        enabled: get().voiceprintSettings.enabled,
        presetMode: mode,
        similarityThreshold: config.similarityThreshold,
        continuityThreshold: config.continuityThreshold,
        minClusterDurationMs: config.minClusterDurationMs,
      };
    }
    saveStoredVoiceprintSettings(nextSettings);
    set({ voiceprintSettings: nextSettings });
  },

  updateVoiceprintSettings: (partial: Partial<VoiceprintConfigSettings>) => {
    const current = get().voiceprintSettings;
    const nextSettings: VoiceprintConfigSettings = {
      ...current,
      ...partial,
      presetMode: partial.presetMode ?? 'custom',
    };
    saveStoredVoiceprintSettings(nextSettings);
    set({ voiceprintSettings: nextSettings });
  },

  resetVoiceprintSettings: () => {
    saveStoredVoiceprintSettings({ ...DEFAULT_VOICEPRINT_SETTINGS });
    set({ voiceprintSettings: { ...DEFAULT_VOICEPRINT_SETTINGS } });
  },

  setInsightError: (err: string | null) => {
    set({ insightError: err });
  },

  setMeetingSpeakerMode: (mode: 'single' | 'balanced' | 'sensitive') => {
    if (mode === 'single') {
      get().updateVoiceprintSettings({ enabled: false, presetMode: 'single' });
    } else {
      const config = VOICEPRINT_PRESET_CONFIGS[mode];
      get().updateVoiceprintSettings({
        enabled: true,
        presetMode: mode,
        similarityThreshold: config.similarityThreshold,
        continuityThreshold: config.continuityThreshold,
        minClusterDurationMs: config.minClusterDurationMs,
      });
    }
  },

  // 第三方会议软件感知与快捷悬浮挂件
  setDetectedMeetingApp: (app: DetectedMeetingApp | null) => {
    if (!app) {
      set({
        detectedMeetingApp: null,
        // 会议结束后（麦克风释放）自动清空已忽略应用的防打扰锁，确保下次入会能够重新灵敏感知
        dismissedMeetingAppUntil: {},
      });
      return;
    }
    const state = get();
    if (!state.meetingDetectionSettings.enabled) {
      set({ detectedMeetingApp: null });
      return;
    }
    if (state.status !== 'IDLE') {
      // 正在开会或结算中，绝对不打扰用户
      set({ detectedMeetingApp: null });
      return;
    }
    const dismissedUntil = state.dismissedMeetingAppUntil[app.appId] || 0;
    if (dismissedUntil > Date.now()) {
      // 处于 30 分钟防打扰静默期内
      return;
    }
    set({ detectedMeetingApp: app });
  },

  dismissDetectedMeetingApp: (appId: string) => {
    const until = Date.now() + 30 * 60 * 1000; // 30 分钟防打扰
    set((state) => ({
      dismissedMeetingAppUntil: {
        ...state.dismissedMeetingAppUntil,
        [appId]: until,
      },
      detectedMeetingApp: state.detectedMeetingApp?.appId === appId ? null : state.detectedMeetingApp,
    }));
  },

  quickStartDetectedMeeting: async (app: DetectedMeetingApp) => {
    get().startMeeting(`${app.appName} 讨论`);
    set({ detectedMeetingApp: null, activeWindow: 'workbench', currentRoute: 'record' });
    if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        await invoke('toggle_floating_mode', { toFloating: false });
      } catch (e) {
        console.warn('[MeetingStore] 展开工作台失败:', e);
      }
    }
  },

  updateMeetingDetectionSettings: async (settings: Partial<MeetingDetectionSettings>) => {
    const current = get().meetingDetectionSettings;
    const next: MeetingDetectionSettings = {
      enabled: typeof settings.enabled === 'boolean' ? settings.enabled : current.enabled,
      floatingWidget:
        typeof settings.floatingWidget === 'boolean'
          ? settings.floatingWidget
          : current.floatingWidget,
      autoStopOnSilence:
        typeof settings.autoStopOnSilence === 'boolean'
          ? settings.autoStopOnSilence
          : current.autoStopOnSilence,
      autoStopSilenceMinutes:
        settings.autoStopSilenceMinutes !== undefined
          ? normalizeAutoStopSilenceMinutes(settings.autoStopSilenceMinutes)
          : current.autoStopSilenceMinutes,
    };
    saveStoredDetectionSettings(next);
    set((state) => ({
      meetingDetectionSettings: next,
      detectedMeetingApp: next.enabled ? state.detectedMeetingApp : null,
      autoStopState: !next.autoStopOnSilence
        ? {
            ...state.autoStopState,
            phase: 'idle',
            silenceElapsedMs: 0,
            countdownRemainingSeconds: null,
            triggerReason: null,
          }
        : state.autoStopState,
    }));
    if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        await invoke('set_floating_pill_visible', { visible: next.floatingWidget });
      } catch (e) {
        console.warn('[MeetingStore] 调用 set_floating_pill_visible 失败:', e);
      }
    }
  },

  setAutoStopSnapshot: (snapshot: SilenceMonitorSnapshot) => {
    const { status, isDrainingAsr, isGeneratingSummary, autoStopState } = get();
    if (status !== 'RECORDING' || isDrainingAsr || isGeneratingSummary) {
      if (snapshot.phase === 'idle') {
        set({
          autoStopState: {
            ...autoStopState,
            phase: 'idle',
            silenceElapsedMs: 0,
            countdownRemainingSeconds: null,
            triggerReason: null,
          },
        });
      }
      return;
    }

    set({
      autoStopState: {
        ...autoStopState,
        phase: snapshot.phase,
        silenceElapsedMs: snapshot.silenceElapsedMs,
        countdownRemainingSeconds: snapshot.countdownRemainingSeconds,
        countdownTotalSeconds: AUTO_STOP_COUNTDOWN_SECONDS,
        triggerReason: snapshot.triggerReason,
      },
    });
  },

  keepRecordingFromAutoStop: () => {
    const { status, meetingDetectionSettings, autoStopState } = get();
    if (status !== 'RECORDING') return;
    const enabled = meetingDetectionSettings.autoStopOnSilence;
    set({
      autoStopState: {
        ...autoStopState,
        phase: enabled ? 'monitoring' : 'idle',
        silenceElapsedMs: 0,
        countdownRemainingSeconds: null,
        triggerReason: null,
      },
    });
    for (const listener of autoStopResetListeners) {
      try {
        listener();
      } catch {}
    }
  },

  confirmAutoStopNow: async () => {
    const state = get();
    if (
      state.status === 'IDLE' ||
      state.status === 'ENDED' ||
      state.isGeneratingSummary ||
      state.isDrainingAsr
    ) {
      return;
    }
    set({
      autoStopState: {
        ...state.autoStopState,
        phase: 'stopping',
        countdownRemainingSeconds: null,
        triggerReason: null,
      },
    });
    await get().endMeeting();
  },

  triggerAutoStopEndMeeting: async () => {
    const state = get();
    if (
      state.status !== 'RECORDING' ||
      state.isGeneratingSummary ||
      state.isDrainingAsr ||
      (state.autoStopState.phase !== 'countdown' && state.autoStopState.phase !== 'stopping')
    ) {
      return;
    }
    const targetMeetingId = state.meetingId;
    set({
      autoStopState: {
        ...state.autoStopState,
        phase: 'stopping',
        countdownRemainingSeconds: null,
      },
    });
    await get().endMeeting();
    const after = get();
    const archived = Boolean(
      targetMeetingId && after.historyMeetings.some((m) => m.id === targetMeetingId)
    );
    if (after.meetingId === targetMeetingId && after.status === 'ENDED') {
      set({
        autoStopState: {
          ...after.autoStopState,
          phase: 'idle',
          silenceElapsedMs: 0,
          countdownRemainingSeconds: null,
          triggerReason: null,
          lastAutoStoppedNotice: archived
            ? AUTO_STOP_ARCHIVED_NOTICE
            : after.autoStopState.lastAutoStoppedNotice,
        },
      });
    }
  },

  dismissAutoStoppedNotice: () => {
    set((state) => ({
      autoStopState: {
        ...state.autoStopState,
        lastAutoStoppedNotice: null,
      },
    }));
  },

  // 会后 Copilot 问答与纪要就地修订 (018)
  updateMeetingOverview: (meetingId: string, overview: string) => {
    const history = get().historyMeetings.map((m) => {
      if (m.id !== meetingId) return m;
      const ss = m.structuredSummary ? { ...m.structuredSummary, overview } : {
        suggestedTitle: m.title,
        overview,
        decisions: [],
        actions: [],
        risks: [],
        facts: [],
      };
      return { ...m, structuredSummary: ss, summary: overview };
    });
    saveStoredHistoryMeetings(history);
    const active = get().activeSummaryMeeting;
    const nextActive = active && active.id === meetingId ? history.find((m) => m.id === meetingId) || null : active;
    set({ historyMeetings: history, activeSummaryMeeting: nextActive });
  },

  updateMeetingDecision: (meetingId: string, index: number, patch: Partial<SummaryDecisionItem>) => {
    const history = get().historyMeetings.map((m) => {
      if (m.id !== meetingId || !m.structuredSummary) return m;
      const decisions = [...m.structuredSummary.decisions];
      if (decisions[index]) {
        decisions[index] = { ...decisions[index], ...patch };
      }
      return {
        ...m,
        structuredSummary: { ...m.structuredSummary, decisions },
      };
    });
    saveStoredHistoryMeetings(history);
    const active = get().activeSummaryMeeting;
    const nextActive = active && active.id === meetingId ? history.find((m) => m.id === meetingId) || null : active;
    set({ historyMeetings: history, activeSummaryMeeting: nextActive });
  },

  addMeetingDecision: (meetingId: string, decision: SummaryDecisionItem) => {
    const history = get().historyMeetings.map((m) => {
      if (m.id !== meetingId) return m;
      const ss = m.structuredSummary || {
        suggestedTitle: m.title,
        overview: m.summary || '',
        decisions: [],
        actions: [],
        risks: [],
        facts: [],
      };
      const decisions = [...ss.decisions, decision];
      return {
        ...m,
        decisionsCount: decisions.length,
        structuredSummary: { ...ss, decisions },
      };
    });
    saveStoredHistoryMeetings(history);
    const active = get().activeSummaryMeeting;
    const nextActive = active && active.id === meetingId ? history.find((m) => m.id === meetingId) || null : active;
    set({ historyMeetings: history, activeSummaryMeeting: nextActive });
  },

  deleteMeetingDecision: (meetingId: string, index: number) => {
    const history = get().historyMeetings.map((m) => {
      if (m.id !== meetingId || !m.structuredSummary) return m;
      const decisions = m.structuredSummary.decisions.filter((_, i) => i !== index);
      return {
        ...m,
        decisionsCount: decisions.length,
        structuredSummary: { ...m.structuredSummary, decisions },
      };
    });
    saveStoredHistoryMeetings(history);
    const active = get().activeSummaryMeeting;
    const nextActive = active && active.id === meetingId ? history.find((m) => m.id === meetingId) || null : active;
    set({ historyMeetings: history, activeSummaryMeeting: nextActive });
  },

  updateMeetingAction: (meetingId: string, index: number, patch: Partial<SummaryActionItem>) => {
    const history = get().historyMeetings.map((m) => {
      if (m.id !== meetingId || !m.structuredSummary) return m;
      const actions = [...m.structuredSummary.actions];
      if (actions[index]) {
        actions[index] = { ...actions[index], ...patch };
      }
      return {
        ...m,
        structuredSummary: { ...m.structuredSummary, actions },
      };
    });
    saveStoredHistoryMeetings(history);
    const active = get().activeSummaryMeeting;
    const nextActive = active && active.id === meetingId ? history.find((m) => m.id === meetingId) || null : active;
    set({ historyMeetings: history, activeSummaryMeeting: nextActive });
  },

  addMeetingAction: (meetingId: string, action: SummaryActionItem) => {
    const history = get().historyMeetings.map((m) => {
      if (m.id !== meetingId) return m;
      const ss = m.structuredSummary || {
        suggestedTitle: m.title,
        overview: m.summary || '',
        decisions: [],
        actions: [],
        risks: [],
        facts: [],
      };
      const actions = [...ss.actions, action];
      return {
        ...m,
        tasksCount: actions.length,
        structuredSummary: { ...ss, actions },
      };
    });
    saveStoredHistoryMeetings(history);
    const active = get().activeSummaryMeeting;
    const nextActive = active && active.id === meetingId ? history.find((m) => m.id === meetingId) || null : active;
    set({ historyMeetings: history, activeSummaryMeeting: nextActive });
  },

  deleteMeetingAction: (meetingId: string, index: number) => {
    let targetTaskId: string | undefined;
    const history = get().historyMeetings.map((m) => {
      if (m.id !== meetingId || !m.structuredSummary) return m;
      const targetAction = m.structuredSummary.actions[index];
      if (targetAction?.taskId) {
        targetTaskId = targetAction.taskId;
      }
      const actions = m.structuredSummary.actions.filter((_, i) => i !== index);
      return {
        ...m,
        tasksCount: actions.length,
        structuredSummary: { ...m.structuredSummary, actions },
      };
    });
    saveStoredHistoryMeetings(history);
    const active = get().activeSummaryMeeting;
    const nextActive = active && active.id === meetingId ? history.find((m) => m.id === meetingId) || null : active;
    
    if (targetTaskId) {
      const newTasks = get().tasks.filter((t) => t.id !== targetTaskId);
      saveStoredTasks(newTasks);
      set({ historyMeetings: history, activeSummaryMeeting: nextActive, tasks: newTasks });
    } else {
      set({ historyMeetings: history, activeSummaryMeeting: nextActive });
    }
  },

  updateMeetingTranscriptText: (meetingId: string, segmentId: string, newText: string) => {
    const history = get().historyMeetings.map((m) => {
      if (m.id !== meetingId || !m.transcripts) return m;
      const transcripts = m.transcripts.map((t) => (t.id === segmentId ? { ...t, text: newText } : t));
      return { ...m, transcripts };
    });
    saveStoredHistoryMeetings(history);
    const active = get().activeSummaryMeeting;
    const nextActive = active && active.id === meetingId ? history.find((m) => m.id === meetingId) || null : active;
    set({ historyMeetings: history, activeSummaryMeeting: nextActive });
  },

  addMeetingChatMessage: (meetingId: string, message: MeetingChatMessage) => {
    const history = get().historyMeetings.map((m) => {
      if (m.id !== meetingId) return m;
      const chatHistory = [...(m.chatHistory || []), message];
      return { ...m, chatHistory };
    });
    saveStoredHistoryMeetings(history);
    const active = get().activeSummaryMeeting;
    const nextActive = active && active.id === meetingId ? history.find((m) => m.id === meetingId) || null : active;
    set({ historyMeetings: history, activeSummaryMeeting: nextActive });
  },

  applySummaryProposal: (meetingId: string, proposal: SummaryRevisionProposal) => {
    const history = get().historyMeetings.map((m) => {
      if (m.id !== meetingId) return m;
      const ss = m.structuredSummary ? { ...m.structuredSummary } : {
        suggestedTitle: m.title,
        overview: m.summary || '',
        decisions: [],
        actions: [],
        risks: [],
        facts: [],
      };

      if (proposal.targetSection === 'overview') {
        ss.overview = proposal.proposedText;
      } else if (proposal.targetSection === 'decisions') {
        const decisions = [...ss.decisions];
        if (proposal.action === 'replace' && typeof proposal.itemIndex === 'number' && decisions[proposal.itemIndex]) {
          decisions[proposal.itemIndex] = { ...decisions[proposal.itemIndex], content: proposal.proposedText };
        } else if (proposal.action === 'add') {
          decisions.push({ title: proposal.proposedText, content: proposal.reason || proposal.proposedText });
        } else if (proposal.action === 'delete' && typeof proposal.itemIndex === 'number') {
          decisions.splice(proposal.itemIndex, 1);
        }
        ss.decisions = decisions;
      } else if (proposal.targetSection === 'actions') {
        const actions = [...ss.actions];
        if (proposal.action === 'replace' && typeof proposal.itemIndex === 'number' && actions[proposal.itemIndex]) {
          actions[proposal.itemIndex] = { ...actions[proposal.itemIndex], title: proposal.proposedText };
        } else if (proposal.action === 'add') {
          let text = proposal.proposedText;
          let assignee = '待确认';
          let dueDate = '尽快推进';
          const assigneeMatch = text.match(/\[负责人:\s*([^\]]+)\]/);
          if (assigneeMatch) {
            assignee = assigneeMatch[1].trim();
            text = text.replace(assigneeMatch[0], '').trim();
          }
          const dueMatch = text.match(/\[期限:\s*([^\]]+)\]/);
          if (dueMatch) {
            dueDate = dueMatch[1].trim();
            text = text.replace(dueMatch[0], '').trim();
          }
          actions.push({ title: text, assignee, dueDate });
        } else if (proposal.action === 'delete' && typeof proposal.itemIndex === 'number') {
          actions.splice(proposal.itemIndex, 1);
        }
        ss.actions = actions;
      }

      // 标记该 proposal 为已应用
      const chatHistory = m.chatHistory?.map((msg) => {
        if (!msg.proposals) return msg;
        const proposals = msg.proposals.map((p) => (p.id === proposal.id ? { ...p, applied: true } : p));
        return { ...msg, proposals };
      });

      return {
        ...m,
        structuredSummary: ss,
        summary: ss.overview,
        decisionsCount: ss.decisions.length,
        tasksCount: ss.actions.length,
        chatHistory,
      };
    });

    saveStoredHistoryMeetings(history);
    const active = get().activeSummaryMeeting;
    const nextActive = active && active.id === meetingId ? history.find((m) => m.id === meetingId) || null : active;
    set({ historyMeetings: history, activeSummaryMeeting: nextActive });
  },

  // 会议标题自主编辑与 AI 重新提炼 (023)
  updateHistoryMeetingTitle: (meetingId: string, newTitle: string) => {
    const trimmed = newTitle.trim();
    if (!trimmed) return;

    const history = get().historyMeetings.map((m) => {
      if (m.id !== meetingId) return m;
      return {
        ...m,
        title: trimmed,
        structuredSummary: m.structuredSummary
          ? { ...m.structuredSummary, suggestedTitle: trimmed }
          : m.structuredSummary,
      };
    });

    saveStoredHistoryMeetings(history);

    const active = get().activeSummaryMeeting;
    const nextActive = active && active.id === meetingId ? { ...active, title: trimmed } : active;

    // 同步更新 tasks 中的 meetingTitle
    const updatedTasks = get().tasks.map((t) => {
      if (t.meetingId === meetingId) {
        return { ...t, meetingTitle: trimmed };
      }
      return t;
    });
    saveStoredTasks(updatedTasks);

    set({
      historyMeetings: history,
      activeSummaryMeeting: nextActive,
      tasks: updatedTasks,
    });
  },

  regenerateMeetingTitle: async (meetingId: string): Promise<string | null> => {
    const meeting = get().historyMeetings.find((m) => m.id === meetingId) || get().activeSummaryMeeting;
    if (!meeting) return null;

    const transcripts = meeting.transcripts || [];
    const gatewayUrl = get().gatewayUrl;

    try {
      if (transcripts.length > 0) {
        const { byokSettings } = get();
        const isStandaloneConfigured =
          byokSettings.mode === 'standalone' &&
          (Boolean(byokSettings.llmApiKey.trim()) || byokSettings.llmProvider === 'ollama');

        if (isStandaloneConfigured) {
          const directSummary = await getByokLlmClient().generateMeetingSummary(
            {
              meetingId,
              transcripts: transcripts.slice(0, 100).map((t) => ({
                segmentId: t.id,
                speaker: t.speaker,
                text: t.text,
              })),
            },
            byokSettings
          );
          const suggested = directSummary?.suggestedTitle?.trim();
          if (suggested) {
            get().updateHistoryMeetingTitle(meetingId, suggested);
            return suggested;
          }
        } else {
          const res = await fetch(`${gatewayUrl}/gateway/v1/meeting-summary`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              meetingId,
              transcripts: transcripts.slice(0, 100).map((t) => ({
                segmentId: t.id,
                speaker: t.speaker,
                text: t.text,
              })),
            }),
          });

          if (res.ok) {
            const json = await res.json();
            const suggested = json.data?.suggestedTitle?.trim();
            if (suggested) {
              get().updateHistoryMeetingTitle(meetingId, suggested);
              return suggested;
            }
          }
        }
      }
    } catch (err) {
      console.warn('[regenerateMeetingTitle] 网关请求超时或不可达，启用本地决策提取降级:', err);
    }

    // 本地智能提取降级兜底：绝不直接失败放弃
    const firstDecision = meeting.structuredSummary?.decisions?.[0]?.title;
    const firstAction = meeting.structuredSummary?.actions?.[0]?.title;
    const fallbackSeed = firstDecision || firstAction;
    if (fallbackSeed) {
      const cleanSeed = fallbackSeed.replace(/^采用|^推进|^跟进|^确认/, '').trim();
      const localTitle = cleanSeed.length >= 4 ? `${cleanSeed}研讨` : '业务方案研讨与决策对齐';
      get().updateHistoryMeetingTitle(meetingId, localTitle);
      return localTitle;
    }

    // 从实质逐字稿提取（过滤寒暄噪音）
    const substantiveSegments = transcripts.filter(
      (t) => t.text && t.text.length > 6 && !t.text.includes('喂') && !t.text.includes('听得') && !t.text.includes('测试') && !t.text.includes('早啊')
    );
    if (substantiveSegments.length > 0) {
      const segText = substantiveSegments[0].text.replace(/^[0-9\.\-\s]+/, '').slice(0, 14);
      const localTitle = `${segText}讨论`;
      get().updateHistoryMeetingTitle(meetingId, localTitle);
      return localTitle;
    }

    return null;
  },

  regenerateSummaryWithTemplate: async (meetingId: string, templateId: MeetingTemplateId): Promise<boolean> => {
    const meeting = get().historyMeetings.find((m) => m.id === meetingId) || get().activeSummaryMeeting;
    if (!meeting || !meeting.transcripts || meeting.transcripts.length === 0) {
      return false;
    }

    try {
      const { byokSettings } = get();
      const isStandaloneConfigured =
        byokSettings.mode === 'standalone' &&
        (Boolean(byokSettings.llmApiKey.trim()) || byokSettings.llmProvider === 'ollama');

      let newStructuredSummary: any = null;

      if (isStandaloneConfigured) {
        newStructuredSummary = await getByokLlmClient().generateMeetingSummary(
          {
            meetingId,
            templateId,
            transcripts: meeting.transcripts.map((t) => ({
              segmentId: t.id,
              speaker: t.speaker,
              text: t.text,
            })),
            referenceContext: formatReferenceDocsContext(meeting.referenceDocs || get().referenceDocs),
          },
          byokSettings
        );

        if (newStructuredSummary?._usage) {
          const summaryModel = byokSettings.summaryModel || byokSettings.llmModel;
          const costYuan = calculateDeepSeekTokenCostYuan(summaryModel, newStructuredSummary._usage);
          const tokens =
            newStructuredSummary._usage.total_tokens ??
            (newStructuredSummary._usage.prompt_tokens || 0) + (newStructuredSummary._usage.completion_tokens || 0);
          get().recordLocalAiUsage({
            meetingId,
            category: 'summary',
            costYuan,
            tokens,
          });
        }
      }

      if (!newStructuredSummary) {
        return false;
      }

      newStructuredSummary.templateId = templateId;

      // 铁律 3：不可覆盖的人工编辑保护（保留原先已被用户确认的 decisions / actions）
      const prevDecisions = meeting.structuredSummary?.decisions || [];
      const confirmedDecisions = prevDecisions.filter((d) => d.isConfirmed);
      if (confirmedDecisions.length > 0 && Array.isArray(newStructuredSummary.decisions)) {
        const existingTitles = new Set(newStructuredSummary.decisions.map((d: any) => d.title));
        confirmedDecisions.forEach((cd) => {
          if (!existingTitles.has(cd.title)) {
            newStructuredSummary.decisions.unshift(cd);
          }
        });
      }

      const prevActions = meeting.structuredSummary?.actions || [];
      const confirmedActions = prevActions.filter((a) => a.isConfirmed);
      if (confirmedActions.length > 0 && Array.isArray(newStructuredSummary.actions)) {
        const existingActionTitles = new Set(newStructuredSummary.actions.map((a: any) => a.title));
        confirmedActions.forEach((ca) => {
          if (!existingActionTitles.has(ca.title)) {
            newStructuredSummary.actions.unshift(ca);
          }
        });
      }

      const history = get().historyMeetings.map((m) => {
        if (m.id === meetingId) {
          return {
            ...m,
            templateId,
            structuredSummary: newStructuredSummary,
            summary: newStructuredSummary.overview || m.summary,
            decisionsCount: newStructuredSummary.decisions?.length || m.decisionsCount,
            tasksCount: newStructuredSummary.actions?.length || m.tasksCount,
          };
        }
        return m;
      });

      const nextActive =
        get().activeSummaryMeeting?.id === meetingId
          ? {
              ...get().activeSummaryMeeting!,
              templateId,
              structuredSummary: newStructuredSummary,
              summary: newStructuredSummary.overview || get().activeSummaryMeeting!.summary,
              decisionsCount: newStructuredSummary.decisions?.length || get().activeSummaryMeeting!.decisionsCount,
              tasksCount: newStructuredSummary.actions?.length || get().activeSummaryMeeting!.tasksCount,
            }
          : get().activeSummaryMeeting;

      saveStoredHistoryMeetings(history);
      set({
        historyMeetings: history,
        activeSummaryMeeting: nextActive,
      });

      return true;
    } catch (err) {
      console.error('[regenerateSummaryWithTemplate] 模板重新总结失败:', err);
      return false;
    }
  },
}));
