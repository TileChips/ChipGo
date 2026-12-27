export const PHYSICAL_CHECK_RECEIPT = /^verification-\d+\/physical-checks\.json$/;
export const PHYSICAL_CHECK_LOGS = new Map([
  ['stream', 'stream.log'], ['drc', 'klayout-drc.log'], ['drc_well', 'well-review.log'], ['lvs_reference', 'lvs-cdl.log'],
  ['lvs_compare', 'klayout-lvs.log'], ['lvs_report', 'lvs-report.log'],
]);
