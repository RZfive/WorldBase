typedef GroupJson = Map<String, dynamic>;

GroupJson groupMap(Object? value) =>
    value is Map ? value.cast<String, dynamic>() : const {};
List<GroupJson> groupRows(Object? value) => value is List
    ? value
          .whereType<Map>()
          .map((m) => m.cast<String, dynamic>())
          .toList(growable: false)
    : const [];
