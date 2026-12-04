import React from 'react';
import { useMeetingStore } from '../store/useMeetingStore';

/**
 * 静音自动停止并完成归档后的温和确认提示条，复用于主工作台与归档视图。
 */
export const AutoStopArchivedBanner: React.FC = () => {
  const { autoStopState, dismissAutoStoppedNotice } = useMeetingStore();

  if (!autoStopState.lastAutoStoppedNotice) {
    return null;
  }

  return (
    <div
      role="status"
      data-testid="workbench-page-auto-stop-banner-archived"
      className="px-4 py-2 bg-status-success-bg border-b border-status-success-border flex items-center justify-between gap-3 text-xs shrink-0"
    >
      <div className="flex items-center gap-2 text-status-success font-medium min-w-0">
        <span className="shrink-0">✓</span>
        <span className="truncate">{autoStopState.lastAutoStoppedNotice}</span>
      </div>
      <button
        type="button"
        data-testid="workbench-page-auto-stop-btn-dismiss-archived"
        onClick={dismissAutoStoppedNotice}
        className="px-2.5 py-1 rounded border border-status-success-border text-status-success hover:bg-canvas/50 font-medium transition-colors whitespace-nowrap shrink-0"
      >
        知道了
      </button>
    </div>
  );
};
