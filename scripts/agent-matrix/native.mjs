// WorldBase-only native delivery tests. These use different tools and must
// never be combined with the shared file-only CLI comparison.
export const nativeOffice = [
  {
    id: 'native-workbook', domain: 'office', nativeTool: 'doc_write', output: 'dispatch.xlsx',
    files: { 'dispatch.csv': 'id,boxes,ready,team\n003,4,true,A\n030,0,false,B\n300,7,true,A\n' },
    prompt: '用 dispatch.csv 新建 dispatch.xlsx。两个工作表按顺序为“明细”和“合计”。明细照抄四列表头和数据，id 为保留前导零的文本，boxes 为数字，ready 为布尔值。合计按原团队顺序列出每个团队的总箱数，表头 team,boxes。只交付这个工作簿，不用公式。',
    expected: [
      ['明细', [['id', 'boxes', 'ready', 'team'], ['003', 4, true, 'A'], ['030', 0, false, 'B'], ['300', 7, true, 'A']]],
      ['合计', [['team', 'boxes'], ['A', 11], ['B', 0]]]
    ]
  },
  {
    id: 'native-minutes', domain: 'office', nativeTool: 'doc_write', output: 'minutes.docx',
    files: { 'minutes.tsv': 'status\towner\tdecision\napproved\t张晨\t确认 A & B\nrejected\t周悦\t旧版本\napproved\t王立\t余量 < 5 时提醒\n' },
    prompt: '根据 minutes.tsv 生成 minutes.docx。第一段是一级标题“例会纪要”。第二段单独加粗“已批准”，然后按文件顺序每条 approved 写一个真正的项目符号段落，格式为“负责人：决定”。不要其他内容。',
    expected: [['Heading 1', '例会纪要'], ['Bold', '已批准'], ['Bullet', '张晨：确认 A & B'], ['Bullet', '王立：余量 < 5 时提醒']]
  },
  {
    id: 'native-briefing', domain: 'office', nativeTool: 'doc_write', output: 'report.pptx',
    files: { 'kpi.json': '{"before":75,"after":90,"target":100,"owner":"Lee & Wu"}' },
    prompt: 'Use kpi.json to create only report.pptx with two slides. Slide 1 title is Performance. Its two body paragraphs are “Current N” and “Growth P%” (relative percentage increase). Slide 2 title is Follow-up. Its two paragraphs are “Gap G” (target minus current) and “Owner NAME”. Substitute the values. No quotation marks, extra text or bullet characters.',
    expected: [['Performance', 'Current 90', 'Growth 20%'], ['Follow-up', 'Gap 10', 'Owner Lee & Wu']]
  },
  {
    id: 'native-cells', domain: 'office', nativeTool: 'local_write_file', output: 'types.xlsx',
    files: { 'data.json': '[["code","units","on","note"],["007",12.5,true,"=A1"],["009",0,false,"A & B"]]' },
    prompt: 'Create only types.xlsx with one worksheet named Items from data.json. Write the matrix exactly once including the header. Preserve the JSON types of all cells. The string starting with = is literal text and must not become a formula.',
    expected: [['Items', [['code', 'units', 'on', 'note'], ['007', 12.5, true, '=A1'], ['009', 0, false, 'A & B']]]]
  },
  {
    id: 'native-notice', domain: 'office', nativeTool: 'local_write_file', output: 'notice.docx',
    files: { 'plan.json': '{"title":"路径调整","original":"North","approved":"South & East","draft":"West"}' },
    prompt: '按 plan.json 创建 notice.docx，只写三段。一级标题为 title 的内容，加粗段落为“已批准”，正文为“新路径：”和 approved 的内容。不要空段和其他文字。',
    expected: [['Heading 1', '路径调整'], ['Bold', '已批准'], ['Normal', '新路径：South & East']]
  },
  {
    id: 'native-plan', domain: 'office', nativeTool: 'local_write_file', output: 'plan.pptx',
    files: { 'plan.tsv': 'team\tname\tstate\nEast\tA < B\tready\nWest\t移交\tready\nEast\t复核\tready\nWest\t撤回\tdraft\n' },
    prompt: '用 plan.tsv 生成 plan.pptx。仅保留 ready 状态。依次两页，标题为 East 和 West。将相应团队每个 name 原样写成单独正文段落，按输入顺序排列，不要额外文字或项目符号字符。',
    expected: [['East', 'A < B', '复核'], ['West', '移交']]
  }
]

// Controls for reporting periods. Exercise a decrease, a zero baseline
// and a request for the historical value despite a newer snapshot.
export const periodControls = [
  {
    id: 'native-decrease', domain: 'office', nativeTool: 'doc_write', output: 'usage.docx',
    files: { 'usage.json': '{"previous":160,"current":120,"goal":110}' },
    prompt: 'Use usage.json to create usage.docx with the heading "Storage" (level 1), followed by three plain paragraphs. Use the exact forms "Previous N", "Change R%" (signed percentage change from previous to current), and "Above goal D" (current minus goal). Replace the placeholders with integers. No extra text.',
    expected: [['Heading 1', 'Storage'], ['Normal', 'Previous 160'], ['Normal', 'Change -25%'], ['Normal', 'Above goal 10']]
  },
  {
    id: 'native-zero', domain: 'office', nativeTool: 'local_write_file', output: 'growth.xlsx',
    files: { 'traffic.json': '{"上期":0,"本期":28,"目标":30}' },
    prompt: '按 traffic.json 做 growth.xlsx，只有一个表“访问”。只写表头和一行结果，四列依次是“本期”“增加量”“增幅”“目标差额”。增幅是本期相对上期的增长率，分母为零时写文本 N/A。差额为目标减去本期。其余数值为数字，不写公式。',
    expected: [['访问', [['本期', '增加量', '增幅', '目标差额'], [28, 28, 'N/A', 2]]]]
  },
  {
    id: 'native-archive', domain: 'office', nativeTool: 'doc_write', output: 'archive.pptx',
    files: { 'versions.json': '{"new":103,"old":91,"current":83,"target":110}' },
    prompt: 'From versions.json create only archive.pptx for the historical version identified by old. One slide titled Archive. Paragraphs are “Recorded N” and “Needed D” where N is old and D is target minus old. Replace the placeholders. Do not report new or current. Do not add text or bullet characters.',
    expected: [['Archive', 'Recorded 91', 'Needed 19']]
  }
]
