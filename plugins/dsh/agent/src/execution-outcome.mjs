export function executionOutcome(result) {
  if (result?.executionStatus) return result.executionStatus;
  if (result?.running || result?.stopping) return 'running';
  const observed = result?.result ?? result;
  if (result?.blocked || result?.waiting || observed?.blocked || observed?.waiting) return 'blocked';
  if ((!result?.executed && result?.state?.current_verdict?.passed===false) || observed?.execution_passed===false ||
      Number.isInteger(observed?.returncode) && observed.returncode!==0) return 'failed';
  if (result?.passed===false || observed?.passed===false) return 'failed';
  if (result?.error || observed?.error) return 'failed';
  return 'succeeded';
}
