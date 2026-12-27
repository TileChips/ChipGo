export function summary(s) {
  if (!s) return null;
  const {
    id,
    runId,
    tag,
    attempt,
    stage,
    status,
    metrics,
    issues,
    accepted,
    acceptanceId,
    failure,
    parent,
    checkpoint,
    changes,
    cost,
    verificationPolicy,
  } = s;
  return {
    id,
    runId,
    tag,
    attempt,
    stage,
    status,
    metrics,
    issues,
    accepted,
    acceptanceId,
    failure,
    parent,
    checkpoint,
    changes,
    cost,
    verificationPolicy,
  };
}
