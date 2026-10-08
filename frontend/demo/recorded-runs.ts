import astronomyRaw from '../../docs/evidence/workflow-demos/astronomy-checkout/report.json?raw';

import ordersRaw from '../../docs/evidence/workflow-demos/order-fulfillment/report.json?raw';

type RecordedRun = { passed: boolean; originalFilesUnchanged: boolean; finishedAt: string; operations: {operation:string; state:string; durationMs:number; preparation?:{model:string}}[] };
export const recordedRuns: Record<string, RecordedRun> = {
  'order-fulfillment': JSON.parse(ordersRaw) as RecordedRun,
  'astronomy-checkout': JSON.parse(astronomyRaw) as RecordedRun,
};
