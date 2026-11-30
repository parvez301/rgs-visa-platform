import { useEffect, useRef, useState } from "react";
import { crm } from "@rgs/shared";
import { CASE_STATUS_LABELS } from "../labels";
import { PILL_OFF_CLASS, PILL_ON_CLASS } from "../components/controls";

/**
 * CRM-121: the Cases dashboard's status filter as its own dropdown list.
 * One tick box per status, each with the number of cases in that status
 * (tenant-wide, all partners).
 *
 * Every status selected (the Everything default) or none selected both mean
 * "All statuses", and then no box shows a tick: the desk ticks the one status
 * it wants and sees only those cases, instead of unticking fifteen others.
 * Further ticks add statuses; unticking the last one returns to all.
 */
export function StatusFilterMenu({
  selectedCaseStatuses,
  caseCountsByStatus,
  onToggleCaseStatus,
  onSelectOnlyCaseStatus,
  onShowAllStatuses,
}: {
  selectedCaseStatuses: readonly crm.CaseStatus[];
  /** undefined while the counts load or when they failed: the list shows no numbers. */
  caseCountsByStatus: Partial<Record<crm.CaseStatus, number>> | undefined;
  onToggleCaseStatus: (caseStatus: crm.CaseStatus) => void;
  onSelectOnlyCaseStatus: (caseStatus: crm.CaseStatus) => void;
  onShowAllStatuses: () => void;
}) {
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const menuContainerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isMenuOpen) return;
    function closeOnOutsidePointer(pointerEvent: PointerEvent) {
      if (!menuContainerRef.current?.contains(pointerEvent.target as Node)) setIsMenuOpen(false);
    }
    function closeOnEscape(keyboardEvent: KeyboardEvent) {
      if (keyboardEvent.key === "Escape") setIsMenuOpen(false);
    }
    document.addEventListener("pointerdown", closeOnOutsidePointer);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsidePointer);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [isMenuOpen]);

  const isEveryStatusShown =
    selectedCaseStatuses.length === 0 || selectedCaseStatuses.length === crm.CASE_STATUSES.length;
  const statusSummaryLabel = isEveryStatusShown
    ? "All statuses"
    : selectedCaseStatuses.length <= 2
      ? selectedCaseStatuses.map((caseStatus) => CASE_STATUS_LABELS[caseStatus]).join(", ")
      : `${selectedCaseStatuses.length} selected`;

  return (
    <div ref={menuContainerRef} className="relative">
      <button
        type="button"
        aria-haspopup="true"
        aria-expanded={isMenuOpen}
        onClick={() => setIsMenuOpen((isOpen) => !isOpen)}
        className={isEveryStatusShown ? PILL_OFF_CLASS : PILL_ON_CLASS}
      >
        Status · {statusSummaryLabel} ▾
      </button>
      {isMenuOpen && (
        <div
          role="group"
          aria-label="Filter by case status"
          className="absolute left-0 top-full z-30 mt-1 w-80 rounded-xl border border-line bg-paper p-2 shadow-lg"
        >
          <div className="flex items-center justify-between border-b border-line px-2 pb-2 text-xs text-ink-soft">
            <span>{isEveryStatusShown ? "All statuses shown · tick to narrow" : "Cases in each status"}</span>
            <button
              type="button"
              onClick={onShowAllStatuses}
              disabled={isEveryStatusShown}
              className="font-semibold text-ink hover:underline disabled:text-ink-soft disabled:no-underline"
            >
              Show all
            </button>
          </div>
          <ul className="max-h-96 overflow-y-auto pt-1">
            {crm.CASE_STATUSES.map((caseStatus) => {
              const caseCount = caseCountsByStatus?.[caseStatus] ?? (caseCountsByStatus ? 0 : undefined);
              return (
                <li key={caseStatus}>
                  <label className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm text-ink hover:bg-mist">
                    <input
                      type="checkbox"
                      checked={!isEveryStatusShown && selectedCaseStatuses.includes(caseStatus)}
                      onChange={() =>
                        isEveryStatusShown ? onSelectOnlyCaseStatus(caseStatus) : onToggleCaseStatus(caseStatus)
                      }
                    />
                    <span className="flex-1">{CASE_STATUS_LABELS[caseStatus]}</span>
                    {caseCount !== undefined && (
                      <span className="tabular-nums text-xs text-ink-soft" data-testid={`status-count-${caseStatus}`}>
                        {caseCount.toLocaleString()}
                      </span>
                    )}
                  </label>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}
