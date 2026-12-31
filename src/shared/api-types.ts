/**
 * Current HTTP response views, not the underlying account or CLI state.
 * Keep host dependencies type-only; older payloads are handled by the card.
 */
import type { DoubaoCatalogEntry } from '../doubao-catalog.ts'
import type { DoubaoCheckinView, DoubaoSigninResult } from '../doubao-checkin.ts'
import type { cliLoginSnapshot } from '../doubao-cli-upstream.ts'

export type {
  DoubaoAuthView,
  DoubaoCatalogView,
  DoubaoQuotaView,
  QuotaBalanceUsageView,
  QuotaWindowView as DoubaoQuotaWindowView,
} from '../doubao-status.ts'
export type {
  PointsUsageEntry as PointsUsageEntryView,
  PointsUsageModelSummary as PointsUsageModelSummaryView,
  PointsUsageView,
} from '../doubao-points-ledger.ts'
export type { DoubaoCatalogEntry as DoubaoModelEntry, DoubaoModelRate as DoubaoRateTag } from '../doubao-catalog.ts'
export type DoubaoReasoningLevelEntry = DoubaoCatalogEntry['reasoningLevels'][number]

export type { AcpAvailableCommandView, AcpPoolSessionView, AcpPoolStatusView } from '../doubao-acp-pool.ts'
export type { DoubaoCliSkillEntry, DoubaoSkillsView } from '../doubao-skills.ts'
export type {
  DoubaoTaskView, DoubaoPendingPlanView, DoubaoActiveGoalView, DoubaoTasksSnapshotView,
} from '../doubao-tasks.ts'
export type { CloudSessionEntry, CloudSessionExportView, CloudSessionsListView } from '../doubao-cloud-sessions.ts'
export type { CliDiagnosticReportView, CliServiceStatusView } from '../doubao-service.ts'

export type { DoubaoContextWindowUsage as DoubaoContextWindowUsageView } from '../doubao-types.ts'
export type {
  DoubaoLastTurnStatsView, DoubaoModelStatsView, DoubaoSessionStatsEntryView, DoubaoStatsView,
} from '../doubao-stats.ts'

// The route returns the full snapshot, including `ok` (not part of CliLoginSnapshot).
export type DoubaoCliView = Awaited<ReturnType<typeof cliLoginSnapshot>>

export type {
  DoubaoAutoCheckinStatus as DoubaoAutoCheckinStatusView, DoubaoCheckinState, DoubaoCheckinView,
} from '../doubao-checkin.ts'

/** POST /checkin adds a best-effort re-read and the same optional scheduler status as GET. */
export interface DoubaoSignedInView extends DoubaoSigninResult, Pick<DoubaoCheckinView, 'auto'> {
  view?: DoubaoCheckinView
}
