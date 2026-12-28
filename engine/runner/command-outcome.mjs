// Keep transport status separate from confirmed nested command failures.
export function commandOutcome(output, returncode, expectedFailure) {
  const lines=String(output).split(/\r?\n/).filter(l=>!/^\s*(?:EDA_[A-Z_]+=|\{|#|\[?WARNING|warning:)/i.test(l));
  const failureLines=lines.filter(l=>
    /(?:^|\s)[A-Z_]*RC\s*[=:]\s*-?[1-9]\d*\b|^\s*(?:ERROR:|FATAL:|%Error:|Traceback \(most recent call last\))|\b(?:undefined reference to|command not found|FUNCTIONAL_FAIL|SELFCHECK_FAIL)\b|\b(?:collect2: error:|ld:.*undefined reference)/i.test(l)).slice(-12);
  const expected=!!expectedFailure && returncode!==124 && returncode!==125 &&
    expectedFailure.exit_codes?.includes(returncode) && typeof expectedFailure.marker==='string' &&
    lines.some(l=>l.trim()===expectedFailure.marker);
  return {statusScope:'outer-process',nestedFailureEvidence:failureLines,expectedFailureMatched:expected,
    commandSucceeded:!expected&&returncode===0&&!failureLines.length,
    diagnosticCompleted:expected,
    nextActions:failureLines.length&&!expected?['Inspect the inner failure and retain its exit status']:[]};
}

// Host-side Python can emit CRLF alongside LF from a Linux container.
export function commandTail(output) {
  return output
    .replace(/^.*?EDA_COMMAND_PID=\d+\r?\n/s, '')
    .replace(/^EDA_(?:RESOURCES|CONTAINER_STATE)=[^\r\n]*\r?\n/gm, '');
}
