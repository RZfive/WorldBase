"""Local deterministic model replay: exercises REAL app-server's wire requests on synthetic ledger, no external API."""
import argparse,sys,os,pathlib,subprocess,tempfile,threading,http.server,json,time,select,shutil,hashlib,re
B=pathlib.Path(__file__).resolve().parent
fixture=(B.parent/'harness-rs/crates/core/tests/harness_eval/local_ledger.rs').read_text()
INPUTS=dict(re.findall(r'\("([^"]+\.csv)",\s*"([^"]+)"\.into\(\)\)',fixture))
TURNS=re.findall(r'\("([^"]+)",json!\((\{[^}]+\})\)\)',fixture)
assert len(INPUTS)==3 and len(TURNS)==2, "ledger fixture changed; update the scripted tool replies"
REF=[json.loads(v) for _,v in TURNS]
PROMPTS=[p for p,_ in TURNS]
p=argparse.ArgumentParser();p.add_argument('binary');p.add_argument('output');p.add_argument('--assert-full-prefix',action='store_true');p.add_argument('--changed-source',action='store_true');p.add_argument('--reasoning',action='store_true');p.add_argument('--length-recovery',action='store_true');args=p.parse_args()
root=pathlib.Path(tempfile.mkdtemp(prefix='wb-ledger-prefix-'))
work=root/'workspace';work.mkdir()
for name,data in INPUTS.items(): (work/name).write_text(data)
# deterministic sequence; do not score the model (it is a scripted fixture)
first=json.dumps(REF[0],separators=(',',':'))
second=json.dumps(REF[1],separators=(',',':'))
calls=[
 [('read_workspace_file',{'file_path':'shipments.csv'}),('read_workspace_file',{'file_path':'adjustments.csv'}),('read_workspace_file',{'file_path':'deductions.csv'}),('write_workspace_file',{'file_path':'payout.json','content':first,'create_only':True}),('finish_task',{'task_summary':'Verified report.'})],
 [('read_workspace_file',{'file_path':'payout.json'}),('edit_workspace_file',{'file_path':'payout.json','old_string':'"w":18137','new_string':'"w":29669'}),('finish_task',{'task_summary':'Verified report.'})]
]
if args.changed_source:
 REF[1]['w']+=100
 PROMPTS[1]+=' adjustments.csv 刚被外部更新，请重新读取确认。'
 calls[1].insert(0,('read_workspace_file',{'file_path':'adjustments.csv'}))
 calls[1][2][1]['new_string']='"w":29769'
state={'turn':0,'index':0,'requests':[],'error':None,'length_injections':0}
expected_inputs=dict(INPUTS)
class Mock(http.server.BaseHTTPRequestHandler):
 def log_message(self,*args):pass
 def do_POST(self):
  try:
   body=json.loads(self.rfile.read(int(self.headers['Content-Length'])))
   tools=[t.get('function',{}).get('name') for t in body.get('tools',[])]
   if 'read_workspace_file' not in tools:
    delta={'role':'assistant','content':'{}'};reason='stop'
   else:
    turn=state['turn'];i=state['index']; seq=calls[turn]
    state['requests'].append({'turn':turn+1,'i':i+1,'body':body})
    if args.changed_source and turn==1 and i==0:
     # The latest note must flag the changed file. A past check alone is not
     # sufficient. Support baseline's attached note and candidate's tail.
     content=[m.get('content','') for m in body.get('messages',[]) if isinstance(m.get('content'),str)]
     current=next((t for t in reversed(content) if '[LOCAL_SOURCE_CHECK]' in t), '')
     assert 'refresh' in current and 'adjustments.csv' in current, 'missing fresh source check'
     if current.startswith('[WB_LOCAL_REQUEST_ANNOTATIONS]'):
      data=json.loads(current.split('\n',1)[1])
      checks=[json.loads(t[t.index('{'):]) for t in data['source_checks']]
      assert any('adjustments.csv' in x.get('refresh',[]) for x in checks),checks
    if args.length_recovery and turn==0 and i==1 and state['length_injections']<2:
     assert not (work/'should-not-exist.txt').exists(), 'truncated call was executed'
     if state['length_injections']:
      assert '[WB_OUTPUT_LIMIT_RECOVERY]' in json.dumps(body), 'missing length recovery instruction'
     if not state['length_injections']:
      delta={'role':'assistant','tool_calls':[{'index':0,'id':'truncated-partial','type':'function','function':{'name':'write_workspace_file','arguments':json.dumps({'file_path':'should-not-exist.txt','content':'must never execute','create_only':True})}}]}
     else:
      delta={'role':'assistant','content':'incomplete answer'}
     reason='length';state['length_injections']+=1
    elif i>=len(seq): delta={'role':'assistant','content':'Verified report.'};reason='stop'
    else:
     if args.length_recovery and turn==0 and i==1:
      assert '[WB_OUTPUT_LIMIT_RECOVERY]' in json.dumps(body), 'missing recovery instruction on retry'
      assert not (work/'should-not-exist.txt').exists(), 'truncated write was executed'
     name,params=seq[i]
     assert name in tools, (name,tools)
     delta={'role':'assistant','tool_calls':[{'index':0,'id':f't{turn+1}c{i+1}','type':'function','function':{'name':name,'arguments':json.dumps(params)}}]}
     if args.reasoning: delta['reasoning_content']=f'opaque fixture continuation {turn}-{i}'
     reason='tool_calls';state['index']+=1
   self.send_response(200);self.send_header('Content-Type','text/event-stream');self.end_headers()
   self.wfile.write(('data: '+json.dumps({'id':'fixture','choices':[{'index':0,'delta':delta,'finish_reason':reason}]})+'\n\ndata: [DONE]\n\n').encode())
  except Exception as e:
   state['error']=str(e);self.send_response(400);self.end_headers()
server=http.server.ThreadingHTTPServer(('127.0.0.1',0),Mock);threading.Thread(target=server.serve_forever,daemon=True).start()
process=subprocess.Popen([str(pathlib.Path(args.binary).resolve()),'--workspace',str(work),'--data-dir',str(root/'data')],cwd=work,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=open(root/'stderr.log','w'),env={'PATH':os.environ['PATH'],'HOME':str(root),'TMPDIR':str(root)},bufsize=0)
buf=bytearray();seq=0;deadline=time.monotonic()+75
def frame():
 while True:
  if b'\n' in buf:
   line,_,rest=buf.partition(b'\n');buf[:]=rest;return json.loads(line)
  left=deadline-time.monotonic()
  if left<=0 or not select.select([process.stdout],[],[],left)[0]: raise TimeoutError('RPC timeout')
  data=os.read(process.stdout.fileno(),65536)
  if not data:raise EOFError('RPC closed')
  buf.extend(data)
def rpc(method,params):
 global seq
 seq+=1;id=seq
 process.stdin.write((json.dumps({'jsonrpc':'2.0','id':id,'method':method,'params':params},ensure_ascii=False)+'\n').encode());process.stdin.flush()
 while True:
  f=frame()
  if f.get('id')==id:
   if f.get('error'):raise RuntimeError(f['error'])
   return f.get('result',{})
results=[]
try:
 rpc('initialize',{'capabilities':{'platform':'desktop','features':['interactive']}})
 rpc('settings.set',{'key':'providers','value':{'activeProviderId':'test','providers':[{'id':'test','name':'local fixture','apiProtocol':'openai-chat','apiKey':'fixture','baseUrl':'http://127.0.0.1:'+str(server.server_port)+'/v1','activeModel':'deepseek-v4.1-flash','models':[{'id':'deepseek-v4.1-flash','contextWindowK':256}]}]}})
 rpc('conversation.ensure',{'id':'benchmark'})
 for turn,prompt in enumerate(PROMPTS):
  state['turn']=turn;state['index']=0
  if args.changed_source and turn==1:
   old=expected_inputs['adjustments.csv']
   new=old.replace('S170,595','S170,695')
   assert old!=new
   expected_inputs['adjustments.csv']=new
   (work/'adjustments.csv').write_text(new)
  rpc('chat.send',{'conversationId':'benchmark','text':prompt,'workspaceRoot':str(work),'allowedToolNames':['read_workspace_file','write_workspace_file','edit_workspace_file'],'authMode':'strict','subagents':{'mode':'off'},'enableThinking':False})
  while True:
   f=frame()
   if f.get('method')!='event':continue
   e=f.get('params',{});kind=e.get('kind')
   if kind in ('error','permission_request','host_request'):raise RuntimeError(str(e)[:300])
   if kind=='done':break
  got=json.loads((work/'payout.json').read_text())
  assert got==REF[turn],(turn,got)
  for path,data in expected_inputs.items():
   assert (work/path).read_bytes()==data.encode(),path
  results.append({'turn':turn+1,'pass':True,'requests':state['index']})
 assert not state['error'],state['error']
finally:
 process.terminate()
 try:process.wait(3)
 except:process.kill();process.wait()
 server.shutdown()
 def keys(message):
  try: return sorted(json.loads(message.get('content','')).keys())
  except: return []
 summary=[]
 for a,b in zip(state['requests'],state['requests'][1:]):
  prev=a['body']['messages'];curr=b['body']['messages'];idx=0
  while idx<min(len(prev),len(curr)) and prev[idx]==curr[idx]:idx+=1
  x=prev[idx] if idx<len(prev) else {};y=curr[idx] if idx<len(curr) else {}
  summary.append({'from':[a['turn'],a['i']], 'to':[b['turn'],b['i']], 'prev_messages':len(prev),'next_messages':len(curr),'identical_prefix_messages':idx,'tools_equal':a['body'].get('tools')==b['body'].get('tools'),'first_difference':{'old_role':x.get('role'),'new_role':y.get('role'),'old_keys':keys(x),'new_keys':keys(y),'old_length':len(str(x.get('content',''))),'new_length':len(str(y.get('content','')))}})
 out={'results':results,'transitions':summary,'request_count':len(state['requests']),'error':state['error'],'complete_prefix_pairs':sum(x['identical_prefix_messages']==x['prev_messages'] and x['tools_equal'] for x in summary)}
 pathlib.Path(args.output).write_text(json.dumps(out,indent=2))
 print(json.dumps(out,indent=2))
 shutil.rmtree(root,ignore_errors=True)
if args.assert_full_prefix:
 assert all(x['identical_prefix_messages']==x['prev_messages'] and x['tools_equal'] for x in summary),'wire prefix changed'
