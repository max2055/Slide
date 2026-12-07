import { verifyApiQualificationEvidence } from './api-qualification-evidence.mjs';
import { validateResults } from './plan.mjs';

const plan = JSON.parse(process.env.CI_SELECTION);
const checksOnly = process.argv.includes('--checks-only');
validateResults(plan, JSON.parse(process.env.CI_NEEDS), !checksOnly);
if (plan.reuseApiQualification === true && (checksOnly || !plan.artifact)) {
  verifyApiQualificationEvidence(process.env.CI_API_QUALIFICATION_EVIDENCE_DIR);
  console.log('All reused API qualification cases passed in this workflow run.');
}
console.log('All selected CI checks succeeded; unselected checks were skipped as planned.');
