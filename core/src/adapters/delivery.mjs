import {seal} from '../state/evaluation.mjs';
export function selectDelivery(view) {
  const {accepted, delivery} = view.pointers;
  const base = view.snapshot.find((r) => r.id === accepted);
  const row = view.snapshot.find((r) => r.id === (delivery ?? accepted));
  if (!base?.accepted || !row?.accepted || !row.acceptanceId || seal(row) !== seal(base))
    throw Error('Missing or inconsistent delivery seal');
  return row;
}
