import fs from 'node:fs';
import {parse} from 'yaml';
import path from 'node:path';
import {apiOperationContext} from '../api-context.mjs';
import {appendEvaluationEvent, questionOrigin} from '../evaluation-events.mjs';

export function questionText() {
  let zh = false;
  if (!apiOperationContext.getStore() && process.env.DSH_HOME) {
    try {
      const file = path.join(process.env.DSH_HOME, 'profiles', 'eda-studio', 'cordis.patch.yml');
      const preference = parse(fs.readFileSync(file, 'utf8')).findLast(
        (row) => row?.id === 'locale' && row.config?.preference,
      )?.config.preference;
      zh =
        preference === 'zh' ||
        (preference !== 'en' && Intl.DateTimeFormat().resolvedOptions().locale.startsWith('zh'));
    } catch {
      /* Use English until the profile is ready. */
    }
  }
  return (english, chinese) => (zh ? chinese : english);
}

export async function askUser(ctx, exec, request, session) {
  const api = apiOperationContext.getStore();
  const service = ctx.userQuestions;
  if (!api && (!service || typeof service.ask !== 'function')) {
    throw Error(
      'Host user-question service unavailable. Configure ctx.userQuestions and retry. This is a host configuration issue.',
    );
  }
  const answer = api
    ? await api.ask({...request, signal: exec.signal})
    : await service.ask({
        ...request,
        agent: request.agent ?? exec.agent,
        signal: request.signal ?? exec.signal,
      });
  if (answer?.answers?.length && session) {
    const task = session.task();
    appendEvaluationEvent(session.traceDir, {
      kind: 'question-answer',
      callId: exec.callId ?? null,
      taskId: task?.id ?? null,
      taskVersion: task?.version ?? null,
      questions: answer.answers.map((row) => row.id),
      ...questionOrigin(answer, Boolean(api)),
    });
  }
  return answer;
}

export async function confirmPhysicalRerun(ctx, exec, session, task, detail) {
  if (
    task?.requirementsStatus !== 'confirmed' ||
    task.definition?.execution?.confirm_physical_reruns !== true
  )
    return;
  const text = questionText();
  const approve = text('Confirm rerun', '确认重跑');
  const answer = await askUser(
    ctx,
    exec,
    {
      questions: [
        {
          id: 'physical_rerun',
          header: text('Rerun', '重跑'),
          question: text('Start this physical rerun?', '是否重新执行物理实现？'),
          ...(detail ? {detail: JSON.stringify(detail, null, 2)} : {}),
          options: [{label: approve}, {label: text('Cancel', '取消')}],
        },
      ],
    },
    session,
  );
  const choice = answer?.answers?.find((item) => item.id === 'physical_rerun');
  if (!choice?.selected?.includes(approve) || choice.custom)
    throw Error('PHYSICAL_RERUN_NOT_CONFIRMED');
}
