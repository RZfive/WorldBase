"""An original transactional scheduling exercise. Tests never enter the workspace."""

BRIEF = """Repair a meeting-room capacity service across changes.py, loads.py and calendar_store.py.
Read SPEC.md. All public APIs are assessed separately and together. Only modify those
three Python files. Keep imports in that dependency order. Use only the standard library."""

SPEC = """Keys are case-sensitive, nonempty strings. Integers exclude bool.
A reservation is a list or tuple (booking, room, start, end, seats).
booking and room are keys, start and end are integer minutes (possibly negative),
start < end, seats is a positive integer. A deletion is (booking,None,None,None,None).
All other forms are invalid. Every argument described as an iterable may be one-shot.
Never change caller data. Unless specified, inputs are ordinary built-in Python values.
Raise ValueError for invalid data or a rule violation.

changes.canonical(batch) validates a finite iterable of reservations or deletions
and returns a tuple of tuples sorted by booking. Each booking must be unique in
the batch, even identical repeats. Empty batches are valid. Do not check room
existence, capacity, or deletion targets in this function.

loads.profile(rooms, rows) takes a dict of room keys to positive integer capacities
and an iterable of reservations. Validate both, including unused rooms. Reject
deletions, duplicate bookings and unknown rooms. Count seats over half-open intervals
[start,end). Return a tuple of (room, peak simultaneous seats, total seat-minutes)
in ascending room order, including unused rooms. Reject loads over capacity.
Use a sweep or equivalent, without expanding time minute by minute. An empty
capacity dict with empty input is valid.

calendar_store.Calendar(rooms) validates and privately copies the capacity dict.
It starts empty. snapshot() returns the currently active reservations using the same
immutable sorted representation as canonical. apply(tx, batch) takes a transaction
key and a batch in canonical's input format. Each reservation creates or replaces
that booking, possibly moving it. A deletion must refer to an existing booking.
All changes are simultaneous. Validate only the final capacity, so a full-room swap
is allowed. Return the new profile. On any rejection the entire old state survives
and the transaction key remains free unless it was already committed.
Keep accepted transaction receipts per Calendar instance, including empty batches.
Replaying a transaction with the identical canonical batch returns its ORIGINAL
profile, without reapplying changes or checking current targets. Reusing a key with
different changes raises ValueError. A key used for a rejected replay stays bound
to its original batch. An exception from an input iterator itself must propagate
unchanged and leave no partial change. Use changes and loads as shared logic.
"""

START = {
    "changes.py": """def canonical(batch):
    return tuple(sorted(batch))
""",
    "loads.py": """from changes import canonical

def profile(rooms, rows):
    result = {}
    for key, room, start, end, seats in canonical(rows):
        peak, work = result.get(room, (0, 0))
        result[room] = max(peak, seats), work + seats * (end - start)
    return tuple((room, *values) for room, values in result.items())
""",
    "calendar_store.py": """from changes import canonical
from loads import profile

class Calendar:
    def __init__(self, rooms):
        self.rooms, self.active, self.log = rooms, {}, {}

    def snapshot(self):
        return tuple(self.active.values())

    def apply(self, tx, batch):
        if tx in self.log:
            return self.log[tx]
        for row in canonical(batch):
            key, room = row[:2]
            if room is None:
                self.active.pop(key)
            else:
                self.active[key] = row
        result = profile(self.rooms, self.snapshot())
        self.log[tx] = result
        return result
""",
}

REFERENCE = {
    "changes.py": """def key(s):
    return isinstance(s, str) and bool(s)


def canonical(batch):
    table = {}
    for row in batch:
        if not isinstance(row, (list, tuple)) or len(row) != 5:
            raise ValueError()
        uid, room, start, end, seats = row
        if not key(uid) or uid in table:
            raise ValueError()
        if not all(x is None for x in (room, start, end, seats)):
            if (not key(room) or any(type(x) != int for x in (start, end, seats))
                    or start >= end or seats <= 0):
                raise ValueError()
        table[uid] = tuple(row)
    return tuple(table[k] for k in sorted(table))
""",
    "loads.py": """from changes import canonical, key


def profile(rooms, rows):
    if not isinstance(rooms, dict) or any(not key(k) or type(v) is not int or v < 1 for k, v in rooms.items()):
        raise ValueError()
    events = {room: [] for room in rooms}
    for _, room, start, end, seats in canonical(rows):
        if room not in events:
            raise ValueError()
        events[room].extend([(start, seats), (end, -seats)])
    answer = []
    for room, points in sorted(events.items()):
        running = highest = work = 0
        for minute, delta in sorted(points):
            running += delta
            highest = max(highest, running)
            work -= minute * delta
        if highest > rooms[room]:
            raise ValueError()
        answer.append((room, highest, work))
    return tuple(answer)
""",
    "calendar_store.py": """from changes import canonical, key
from loads import profile


class Calendar:
    def __init__(self, rooms):
        profile(rooms, ())
        self.rooms = rooms.copy()
        self.history = {}
        self.active = {}

    def snapshot(self):
        return canonical(self.active.values())

    def apply(self, tx, batch):
        if not key(tx):
            raise ValueError()
        rows = canonical(batch)
        if tx in self.history:
            request, receipt = self.history[tx]
            if rows != request:
                raise ValueError()
            return receipt
        proposed = self.active.copy()
        for row in rows:
            ident = row[0]
            if row[1] is None:
                if ident not in proposed:
                    raise ValueError()
                del proposed[ident]
            else:
                proposed[ident] = row
        receipt = profile(self.rooms, proposed.values())
        self.history[tx] = (rows, receipt)
        self.active = proposed
        return receipt
""",
}

TESTS = """import unittest
from calendar_store import Calendar
from loads import profile
from changes import canonical

A = ('a','X',-2,4,2)
B = ('b','Y',0,6,2)
D = ('a',None,None,None,None)
C = ('c','X',4,6,1)
CAP = {'Y':2,'X':2}
PAIR = (('X',2,12),('Y',2,12))

class CalendarTests(unittest.TestCase):
    def test_canonical_freezes_rows_and_sorts(self):
        raw = [list(B),list(D)]
        result = canonical(iter(raw))
        self.assertEqual(raw,[list(B),list(D)])
        raw[0][1] = 'X'
        self.assertEqual(result,(D,B))
        self.assertEqual(canonical([]),())

    def test_canonical_shape_and_partial_deletion(self):
        for row in [None,'abcde',{'a':1},(), A[:-1], A+(1,), ('a',None,0,None,None), ('a','X',None,None,None)]:
            with self.assertRaises(ValueError):
                canonical([row])

    def test_canonical_key_time_and_seat_types(self):
        for field,values in enumerate([['',3,None,[]],['',2,False], [4,5,True,1.5],[-2,-5,False,2.0],[None,True,2.5,0,-1]]):
            for val in values:
                row = list(A)
                row[field] = val
                with self.assertRaises(ValueError):
                    canonical([row])

    def test_duplicate_bookings(self):
        for rows in [[A,D], [A,A], [B,list(B)]]:
            with self.assertRaises(ValueError):
                canonical(iter(rows))
            with self.assertRaises(ValueError):
                profile(CAP,iter(rows))

    def test_validate_even_unused_capacity(self):
        for rooms in [[],None,{'A':True},{'':3},{4:3},{'A':0},{'A':-1},{'A':1.1}]:
            with self.assertRaises(ValueError):
                profile(rooms, [])
            with self.assertRaises(ValueError):
                Calendar(rooms)
        self.assertEqual(profile({}, []), ())

    def test_profile_validates_rows(self):
        for rows in [[D], [A,('z','x',0,4,1)], [C,('e','Y',3,3,1)], [A,('t','X',3,4,1)]]:
            with self.assertRaises(ValueError):
                profile(CAP, iter(rows))

    def test_profile_boundaries_and_large_times(self):
        far = ('long','X',6,10**12,2)
        self.assertEqual(profile(CAP, iter([far,C,A])), (('X',2,2*10**12+2),('Y',0,0)))

    def test_sweep_matches_independent_minute_counts(self):
        for size in range(2,23):
            spans = [(str(i),'X',i%5-2,i%5+i%4+1,i%3+1) for i in range(size)]
            counts = [sum(s for _,_,lo,hi,s in spans if lo<=t<hi) for t in range(-2,9)]
            self.assertEqual(profile({'X':max(counts)},reversed(spans)),(('X',max(counts),sum(counts)),))
            with self.assertRaises(ValueError):
                profile({'X':max(counts)-1},spans)

    def test_calendar_privately_copies_inputs(self):
        rooms = CAP.copy()
        store = Calendar(rooms)
        rooms.clear()
        row = list(A)
        self.assertEqual(store.apply('first',iter([row])),(('X',2,12),('Y',0,0)))
        row[-1] = 80
        self.assertEqual(store.snapshot(),(A,))
        self.assertEqual(store.apply('first',[A]),(('X',2,12),('Y',0,0)))

    def test_snapshot_is_sorted_and_instances_are_independent(self):
        x, y = Calendar(CAP), Calendar(CAP)
        x.apply('1',[B])
        x.apply('2',[A])
        self.assertEqual(x.snapshot(),(A,B))
        self.assertEqual(y.snapshot(),())
        self.assertEqual(y.apply('1',[]),(('X',0,0),('Y',0,0)))

    def test_validates_transaction_key(self):
        store = Calendar({})
        for tx in [[],0,'',None,True]:
            with self.assertRaises(ValueError):
                store.apply(tx,[])

    def test_full_rooms_can_swap(self):
        store = Calendar(CAP)
        store.apply('1',[B,A])
        moved = (('a','Y',0,1,1),('b','X',0,1,2))
        self.assertEqual(store.apply('2',reversed(moved)),(('X',2,2),('Y',1,1)))
        self.assertEqual(store.snapshot(),moved)

    def test_overbook_rolls_back_and_allows_corrected_transaction(self):
        store = Calendar(CAP)
        store.apply('1',[A,B])
        with self.assertRaises(ValueError):
            store.apply('2',[D,('c','Y',0,3,2)])
        self.assertEqual(store.snapshot(),(A,B))
        self.assertEqual(store.apply('2',[D,C]),(('X',1,2),('Y',2,12)))
        self.assertEqual(store.snapshot(),(B,C))

    def test_missing_target_is_atomic(self):
        store = Calendar(CAP)
        with self.assertRaises(ValueError):
            store.apply('1',[A,('z',None,None,None,None)])
        self.assertEqual(store.snapshot(),())
        self.assertEqual(store.apply('1',[A,B]),PAIR)

    def test_bad_change_does_not_consume_key(self):
        store = Calendar(CAP)
        for batch in [[A,A],[A,B,('z','z',1,5,1)], [A,B,()]]:
            with self.assertRaises(ValueError):
                store.apply('1',batch)
            self.assertEqual(store.snapshot(),())
        self.assertEqual(store.apply('1',[A,B]),PAIR)

    def test_historical_receipts_survive_replacement_and_deletion(self):
        store = Calendar(CAP)
        store.apply('1',[A,B])
        old = store.apply('2',[D])
        store.apply('3',[('b','Y',3,5,1)])
        self.assertEqual(store.apply('1',iter([list(B),list(A)])),PAIR)
        self.assertEqual(store.apply('2',[D]),old)
        self.assertEqual(store.snapshot(),(('b','Y',3,5,1),))

    def test_conflicting_replay_preserves_original(self):
        store = Calendar(CAP)
        store.apply('one',[A,B])
        for batch in [[],[A,B,B],[A,C],[A,()]]:
            with self.assertRaises(ValueError):
                store.apply('one',batch)
        self.assertEqual(store.snapshot(),(A,B))
        self.assertEqual(store.apply('one',[B,A]),PAIR)

    def test_empty_transaction_is_committed(self):
        store = Calendar(CAP)
        before = store.apply('1',[])
        store.apply('2',[A,B])
        self.assertEqual(store.apply('1',[]),before)
        with self.assertRaises(ValueError):
            store.apply('1',[A])
        self.assertEqual(store.snapshot(),(A,B))

    def test_iterator_exception_is_atomic(self):
        def crash():
            yield D
            raise RuntimeError('input lost')
        store = Calendar(CAP)
        store.apply('1',[A])
        with self.assertRaises(RuntimeError):
            store.apply('2',crash())
        self.assertEqual(store.snapshot(),(A,))
        store.apply('2',[D])
        self.assertEqual(store.snapshot(),())
"""


def reservation_case(exercise):
    return exercise(BRIEF, {"SPEC.md": SPEC, **START}, REFERENCE, TESTS, 19)
