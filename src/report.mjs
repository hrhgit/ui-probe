export function formatHumanReport(report) {
  const lines = [];
  const { summary, jobs } = report;

  lines.push(
    `ui-probe: ${summary.passedJobs}/${summary.totalJobs} passed | ` +
    `errors=${summary.errors} warnings=${summary.warnings} | ` +
    `concurrency=${report.concurrency} | wall=${report.wallMs}ms`
  );

  for (const job of jobs) {
    if (!job) continue;
    const status = job.ok ? 'PASS' : 'FAIL';
    const counts = job.findings.length
      ? ` (${job.findings.filter((f) => f.severity === 'error').length} err, ${job.findings.filter((f) => f.severity === 'warning').length} warn)`
      : '';
    lines.push(`  [${status}] ${job.id} (${job.durationMs}ms)${counts}`);
    if (job.screenshot) {
      lines.push(`         shot: ${job.screenshot}`);
    }
    for (const f of job.findings) {
      const targetStr = f.selector || f.container || '(page)';
      lines.push(`         - [${f.severity.toUpperCase()} L${f.layer}] ${f.rule} @ ${targetStr}: ${f.message}`);
      if (f.hint) {
        lines.push(`           hint: ${f.hint}`);
      }
    }
  }

  return lines.join('\n');
}
