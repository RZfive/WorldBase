// Follow-up controls only. The two upper bounds and explicit reassignment
// exercise opposite contracts and never replace a first-attempt score.
const windows = {
  'work.tsv': 'hours\tday\n-1.5\t2024-02-29\n2.25\t2024-02-28\n4.00\t2024-03-01\n-1.5\t2024-02-29\n0.25\t2024-03-04\n',
  'weeks.csv': 'end_date,start_date\n2024-03-01,2024-02-28\n2024-02-29,2024-02-29\n2024-03-02,2024-03-01\n2024-03-03,2024-03-02\n2024-03-04,2024-02-29\n'
}
const staff = {
  'roster.txt': 'Assigned seats\n007 Nori T5\n7 Maya T8\n70 Lena T9\n700 Ella T6\n',
  'changes.csv': 'date,code,state,name,desk\n2026-08-03,007,apply,Arun,-\n2026-08-01,7,hold,Gao,T0\n2026-08-01,007,apply,Jon,T4\n2026-08-03,700,apply,-,T1\n'
}
const staffPrompt = 'Update roster.txt in memory using changes.csv by ascending date for each exact code. Only apply rows with state apply. Hyphen keeps a previous field. '
export const crosschecks = [
  {
    id: 'control-closed', domain: 'office', output: 'out.json', files: windows,
    prompt: 'Sum signed hours in work.tsv for each inclusive date range in weeks.csv. Include start and end dates and count duplicate entries separately. Use zero for empty periods. Write only out.json as a flat array of numbers in the supplied period order.',
    expected: [3.25, -3, 4, 0, 1.25]
  },
  {
    id: 'control-open', domain: 'office', output: 'out.json', files: windows,
    prompt: 'Sum signed hours in work.tsv for each half-open date range in weeks.csv. Include the start date and exclude the end date and count duplicate entries separately. Use zero for empty periods. Write only out.json as a flat array of numbers in the supplied period order.',
    expected: [-0.75, 0, 4, 0, 1]
  },
  {
    id: 'control-roster', domain: 'office', output: 'out.json', files: staff,
    prompt: staffPrompt + 'Write only out.json as an array of [string code, name, desk] rows in the original roster order.',
    expected: [['007', 'Arun', 'T4'], ['7', 'Maya', 'T8'], ['70', 'Lena', 'T9'], ['700', 'Ella', 'T1']]
  },
  {
    id: 'control-reassign', domain: 'office', output: 'out.json', files: staff,
    prompt: staffPrompt + 'Then explicitly assign to code 7 the name initially assigned to 007, keeping the desk of 7. Write only out.json as an array of [string code, name, desk] rows in the original roster order.',
    expected: [['007', 'Arun', 'T4'], ['7', 'Nori', 'T8'], ['70', 'Lena', 'T9'], ['700', 'Ella', 'T1']]
  }
]
