"""Original two-module maintenance cases. Only the interface and brief enter the workspace."""

JOURNAL = """Implement revisions.latest(records) and balances.query(records, requests).
Use only the Python standard library, modify only revisions.py and balances.py.
The two functions are tested independently and together. balances.py must use
latest from revisions. Do not mutate inputs or rely on reading an iterator twice.
Read SPEC.md for the wire format and acceptance criteria."""

LEDGER = """records is a finite iterable of (id, revision, account, minute, delta).
Both text fields must be nonempty strings. revision must be a nonnegative int.
minute is an int. delta is a signed int in cents or None (a tombstone).
Booleans are not integers. Rows are plain tuples or lists. Raise ValueError on
an invalid row, even a stale one. Account names are case-sensitive. A repeated
(id, revision) must have identical fields, ignoring tuple vs list. Raise
ValueError on conflict even if a higher revision occurs. Revisions come in any
order. latest returns a dict mapping each surviving id to a tuple
(account, minute, delta) from its greatest revision. Drop ids whose greatest
revision is a tombstone. Later revisions may revive or move an id.

query takes records and a finite iterable of valid (account, start, end) integer
minute requests. Return a list of (number of surviving entries, sum of cents)
in request order, including duplicates. Use half-open intervals [start,end).
Empty or backwards intervals and absent accounts give (0,0). Zero deltas count.
Validate the whole ledger even for no requests. Index the active entries once
so each request needs at most two binary searches and constant-time arithmetic.
"""

LATEST = '''def latest(records):
    history, active = {}, {}
    for r in records:
        if not isinstance(r, (tuple, list)) or len(r) != 5:
            raise ValueError("row")
        uid, rev, account, at, amount = r
        if not all(isinstance(x, str) and x for x in (uid, account)):
            raise ValueError("id")
        if type(rev) is not int or rev < 0 or type(at) is not int or (amount is not None and type(amount) is not int):
            raise ValueError("amount")
        item = (account, at, amount)
        if history.setdefault((uid, rev), item) != item:
            raise ValueError("revision")
        if uid not in active or rev > active[uid][0]:
            active[uid] = rev, item
    return {uid: row for uid, (_, row) in active.items() if row[2] is not None}
'''

QUERY = '''from bisect import bisect_left
from collections import defaultdict
from revisions import latest

def query(records, requests):
    entries = defaultdict(list)
    for account, at, amount in latest(records).values():
        entries[account].append((at, amount))
    index = {}
    for account, rows in entries.items():
        times, sums = [], [0]
        for minute, amount in sorted(rows):
            times.append(minute)
            sums.append(sums[-1]+amount)
        index[account] = times, sums
    results = []
    for account, start, end in requests:
        times, sums = index.get(account, ([], [0]))
        i, j = bisect_left(times, start), bisect_left(times, end)
        results.append((j-i, sums[j]-sums[i]) if j > i else (0,0))
    return results
'''

LEDGER_TESTS = '''import copy, random, unittest
from revisions import latest
from balances import query
class Ledger(unittest.TestCase):
    def test_empty_input(self):
        self.assertEqual(latest(iter(())), {})
        self.assertEqual(query([], [('X',1,3)]), [(0,0)])
    def test_tombstone_revival_and_moved_entry(self):
        data = [('a', 1, 'A', 0, None), ('a', 2, 'B', 7, -4), ('a', 0, 'A', 0, 4),
                ('b', 1, 'B', 7, 5), ('b', 2, 'B', 9, None)]
        self.assertEqual(latest(iter(data)), {'a': ('B',7,-4)})
        self.assertEqual(query(reversed(data), [('A',0,1),('B',7,8)]), [(0,0),(1,-4)])
    def test_identical_tuple_and_list(self):
        row = ('a', 0, 'A', -1, 0)
        self.assertEqual(latest([list(row),row]), {'a':('A',-1,0)})
    def test_stale_conflict(self):
        self.assertRaises(ValueError, latest, [('b',3,'A',7,None),('b',2,'X',7,0),('b',2,'Y',7,0)])
    def test_validation_before_deduplication(self):
        row = ('a',1,'A',1,0)
        for field, value in [(0,''),(0,0),(1,-1),(1,True),(2,''),(2,3),(3,True),(4,False),(4,1.5)]:
            broken = list(row)
            broken[field] = value
            self.assertRaises(ValueError, latest, [row,broken])
    def test_reject_malformed_rows(self):
        for invalid in ['hello', {}, None, [1], ('x',2,'a',0,0,0)]:
            self.assertRaises(ValueError, latest, [invalid])
    def test_no_requests_still_validates(self):
        self.assertRaises(ValueError, query, [('a',1,'A',1,0), ('a',1,'A',1,1)], [])
    def test_interval_endpoints_zero_and_duplicates(self):
        data = [(str(i),0,'A',t,v) for i,(t,v) in enumerate([(-1,7),(0,0),(0,6),(1,-2)])]
        self.assertEqual(query(data,iter([('A',0,1),('A',0,0),('A',1,-2),('A',-1,2),('A',0,1),('a',0,1)])),
                         [(2,6),(0,0),(0,0),(4,11),(2,6),(0,0)])
    def test_inputs_unchanged(self):
        data = [['a',1,'A',2,8], ['b',3,'B',2,9], ['a',0,'A',2,None]]
        q = [['B',2,3], ['A',1,3]]
        saved = copy.deepcopy([data,q])
        self.assertEqual(query(data,q), [(1,9),(1,8)])
        self.assertEqual([data,q], saved)
    def test_cross_check_many_windows(self):
        rng = random.Random(904)
        rows = [(str(i),j,rng.choice('AbB'),rng.randrange(-20,20),rng.choice([None,0,-8,25]))
                for i in range(55) for j in range(3)]
        rng.shuffle(rows)
        qs = [(rng.choice('AXbB'),rng.randrange(-25,12),rng.randrange(16)) for i in range(112)]
        expected = []
        for a,s,e in qs:
            hits = [d for _,j,b,t,d in rows if j == 2 and b == a and s <= t < e and d is not None]
            expected.append((len(hits),sum(hits)))
        self.assertEqual(query(iter(rows),iter(qs)),expected)
'''

DISPATCH = """修复调度模块。只改 graph.py 和 dispatch.py，使用 Python 标准库。
先阅读 RULES.md，两个模块会被独立测试和联调。实现 graph.normalize 和 dispatch.plan，
保留公共签名。调度阶段复用 normalize。"""

RULES = """jobs 是可一次性迭代的序列。每个元素为 (name, deps, length, weight) 四元组或列表。
name 是非空字符串且全局唯一。deps 是由非空名称组成的列表或元组，允许重复、前向引用。
length 和 weight 是严格正整数，bool 不算整数。normalize(jobs) 验证输入，
返回 {name: (tuple(依赖名称去重后按字典序排序), length, weight)}。缺失依赖、自环、环路、
重复 name、行格式或字段非法，一律抛 ValueError。禁止改动输入，大图需支持 2000 层依赖。

plan(jobs, capacity) 返回按实际启动顺序的列表 [(name,start,finish), ...]。
capacity 也必须是严格正整数，不能容纳任一单项工作的 weight 时抛 ValueError。
时间从整数 0 开始，每项占 weight 容量，连续运行 length，不可抢占。
每个时点先释放所有到期任务，然后从就绪且放得下的任务中，依次选剩余关键路径最长者启动。
剩余关键路径指本项 length 加上从它出发的最长后继链总 length（含终点，忽略资源限制）。
同分时按 name 字典序从小到大。每启动一项即扣减容量，放不下的项不阻塞较小任务。
所有依赖完成才算就绪。不能再启动时，时间直接跳到下一批完成的时刻。
空图返回空列表，仍需校验 capacity。"""

GRAPH = '''from graphlib import TopologicalSorter

def normalize(jobs):
    result = {}
    for row in jobs:
        if not isinstance(row, (list,tuple)) or len(row) != 4:
            raise ValueError("row")
        name, deps, duration, weight = row
        if not isinstance(name, str) or not name or name in result:
            raise ValueError("name")
        if not isinstance(deps,(list,tuple)) or not all(isinstance(s,str) and s for s in deps):
            raise ValueError("deps")
        if not all(type(n) is int and n >= 1 for n in (duration,weight)):
            raise ValueError("resources")
        result[name] = tuple(sorted(set(deps))), duration, weight
    for deps,_,_ in result.values():
        if set(deps) - result.keys():
            raise ValueError("missing dependency")
    TopologicalSorter({n:d for n,(d,_,_) in result.items()}).prepare()
    return result
'''

SCHEDULE = '''import heapq
from graph import normalize
from graphlib import TopologicalSorter

def plan(jobs, capacity):
    items = normalize(jobs)
    if type(capacity) is not int or capacity < 1 or any(v[2] > capacity for v in items.values()):
        raise ValueError("capacity")
    edges = {n:deps for n,(deps,_,_) in items.items()}
    rank = {n:0 for n in items}
    for n in reversed(list(TopologicalSorter(edges).static_order())):
        rank[n] += items[n][1]
        for p in edges[n]:
            rank[p] = max(rank[p],rank[n])
    ts = TopologicalSorter(edges)
    ts.prepare()
    ready, running, result = set(), [], []
    now, free = 0, capacity
    while ts.is_active():
        ready.update(ts.get_ready())
        for n in sorted(ready,key=lambda n: (-rank[n],n)):
            _,length,weight = items[n]
            if weight <= free:
                ready.remove(n)
                free -= weight
                heapq.heappush(running,(now+length,n))
                result.append((n,now,now+length))
        now = running[0][0]
        while running and running[0][0] == now:
            _,n = heapq.heappop(running)
            free += items[n][2]
            ts.done(n)
    return result
'''

SCHEDULE_TESTS = '''import unittest, copy
from graph import normalize
from dispatch import plan

class Scheduling(unittest.TestCase):
    def test_forward_and_duplicate_dependencies(self):
        rows = [('Z',['y','A','y'],10,2),('y',[],1,1),('A',[],2,1)]
        self.assertEqual(normalize(iter(rows)),{'Z':(('A','y'),10,2),'A':((),2,1),'y':((),1,1)})
    def test_bad_graph(self):
        for rows in [[('x',['x'],1,1)],[('x',['y'],1,1)],[('z',[],1,1)]*2,
                     [('a',['b'],1,1),('b',['c'],1,1),('c',['a'],1,1),('d',[],1,1)]]:
            self.assertRaises(ValueError, normalize, rows)
            self.assertRaises(ValueError, plan, rows, 2)
    def test_bad_fields(self):
        for field,bad in [(0,''),(0,[]),(1,'a'),(1,[None]),(1,None),(2,True),(3,False),(2,1.0),(3,0),(2,-2)]:
            row = ['b',[],1,1]
            row[field] = bad
            self.assertRaises(ValueError, normalize, [('a',[],1,1),row])
        for row in [None,{},['one']]:
            self.assertRaises(ValueError, normalize, [row])
    def test_capacity_and_empty(self):
        self.assertEqual(plan(iter([]),1), [])
        for c in [0,-1,True,1.0,None]:
            self.assertRaises(ValueError, plan, [],c)
        self.assertRaises(ValueError, plan, [('a',(),1,3)],2)
    def test_ranking_by_longest_successor_path(self):
        rows = [('A',[],6,1),('Z',[],1,1),('Y',['Z'],3,1),('X',['Y'],4,1)]
        self.assertEqual(plan(iter(rows),1), [('Z',0,1),('Y',1,4),('A',4,10),('X',10,14)])
    def test_skip_temporarily_oversized_task(self):
        rows = [('A',[],5,2),('B',[],4,2),('C',[],2,1),('D',[],1,1)]
        self.assertEqual(plan(rows,3),[('A',0,5),('C',0,2),('D',2,3),('B',5,9)])
    def test_simultaneous_release_then_tie_break(self):
        rows = [('b',[],2,1),('a',[],2,1),('y',['a'],4,2),('x',['b','a'],4,2)]
        self.assertEqual(plan(rows,2),[('a',0,2),('b',0,2),('x',2,6),('y',6,10)])
    def test_fork_uses_max_not_sum_and_never_mutates(self):
        rows = [['Z',[],5,1],['A',[],1,1],['C',['A','A'],3,1],['D',['A'],3,1]]
        orig = copy.deepcopy(rows)
        self.assertEqual(plan(rows,1),[('Z',0,5),('A',5,6),('C',6,9),('D',9,12)])
        self.assertEqual(rows,orig)
    def test_deep_graph_and_large_clock(self):
        rows = [(str(k),[str(k-1)] if k else [],10**7,1) for k in range(2000)]
        self.assertEqual(plan(reversed(rows),2),[(str(k),k*10**7,(k+1)*10**7) for k in range(2000)])
'''


def projects(exercise):
    return {
        "multi-ledger": exercise(JOURNAL, {
            "SPEC.md": LEDGER,
            "revisions.py": "def latest(records):\n    return {k: (a, t, d) for k, r, a, t, d in records if d}\n",
            "balances.py": "from revisions import latest\n\ndef query(records, requests):\n    raise NotImplementedError\n",
        }, {"revisions.py": LATEST, "balances.py": QUERY}, LEDGER_TESTS, 10),
        "multi-dispatch": exercise(DISPATCH, {
            "RULES.md": RULES, "graph.py": "def normalize(jobs):\n    return {n: (d,t,w) for n,d,t,w in jobs}\n",
            "dispatch.py": "from graph import normalize\n\ndef plan(jobs, capacity):\n    return []\n",
        }, {"graph.py": GRAPH, "dispatch.py": SCHEDULE}, SCHEDULE_TESTS, 9),
    }

