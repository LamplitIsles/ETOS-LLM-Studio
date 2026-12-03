import { queryDb, Schema, type Store } from '@livestore/livestore';
import { chatSchema } from './chat-events';
import { validateRow, type SyncRow, type SyncScope } from './recent';

const rowSchema = Schema.Struct({
  id: Schema.String, sessionId: Schema.String, messageId: Schema.String, orderKey: Schema.String,
  segmentIndex: Schema.Number, createdAt: Schema.Number, turnId: Schema.NullOr(Schema.String),
  operationId: Schema.NullOr(Schema.String), role: Schema.Literals(['user', 'agent', 'notice']), text: Schema.String, renderJson: Schema.String,
});

export function timelineStore(store: Store<typeof chatSchema>, scope: SyncScope) {
  return {
    hasOperation(operationId: string) {
      const id = JSON.stringify([scope.sessionId, operationId, -1]);
      return store.query<{ operationId: string }[]>({
        query: "SELECT operationId FROM chat_rows WHERE id = ? AND sessionId = ? AND segmentIndex = -1 AND role = 'user' AND messageId = operationId AND operationId = ?",
        bindValues: [id, scope.sessionId, operationId],
      }).length === 1;
    },
    watch(limit: number, update: (rows: readonly SyncRow[]) => void) {
      const query = queryDb({
        query: 'SELECT * FROM chat_rows WHERE sessionId = ? ORDER BY orderKey DESC, segmentIndex DESC LIMIT ?',
        bindValues: [scope.sessionId, limit + 1], schema: Schema.Array(rowSchema), queriedTables: new Set(['chat_rows']),
      });
      return store.subscribe(query, rows => {
        try { update(rows.map(row => validateRow(row, scope.sessionId))); } catch { /* Keep the last validated view. */ }
      });
    },
    watchOperations(operations: readonly string[], confirmed: (ids: readonly string[]) => void) {
      // CFL user source IDs are operation IDs. Probe only pending keys through
      // the existing primary key; reactive queries also catch older rows that
      // materialize after the current page has already been published.
      const unsubscribes: Array<() => void> = [];
      try {
        for (let start = 0; start < operations.length; start += 200) {
          const ids = operations.slice(start, start + 200);
          const keys = ids.map(id => JSON.stringify([scope.sessionId, id, -1]));
          const matches = queryDb({
            query: `SELECT operationId FROM chat_rows WHERE id IN (${keys.map(() => '?').join(',')}) AND sessionId = ? AND segmentIndex = -1 AND role = 'user' AND messageId = operationId`,
            bindValues: [...keys, scope.sessionId], schema: Schema.Array(Schema.Struct({ operationId: Schema.String })), queriedTables: new Set(['chat_rows']),
          });
          const expected = new Set(ids);
          unsubscribes.push(store.subscribe(matches, rows => confirmed(rows.map(row => row.operationId).filter(id => expected.has(id)))));
        }
      } catch (error) { for (const unsubscribe of unsubscribes) unsubscribe(); throw error; }
      return () => { for (const unsubscribe of unsubscribes) unsubscribe(); };
    },
    contains(rows: readonly SyncRow[]) {
      if (!rows.length) return true;
      const found = store.query<SyncRow[]>({ query: `SELECT * FROM chat_rows WHERE sessionId = ? AND id IN (${rows.map(() => '?').join(',')})`, bindValues: [scope.sessionId, ...rows.map(row => row.id)] });
      const byId = new Map(found.map(row => [row.id, row]));
      return rows.every(row => {
        const actual = byId.get(row.id);
        return !!actual && (Object.keys(row) as Array<keyof SyncRow>).every(key => actual[key] === row[key]);
      });
    },
    close: () => store.shutdownPromise(),
  };
}
