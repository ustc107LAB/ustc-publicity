// Local contract fixture for PostgREST's atomic conditional UPDATE. It is never
// included in a deployed Function and does not stand in for actual platform QA.
export function createNativeTestClient({ delay = 0, beforeOperation } = {}) {
  const tables = new Map();
  const copy = (value) => structuredClone(value);
  function from(table) {
    if (!tables.has(table)) tables.set(table, new Map());
    const rows = tables.get(table);
    let operation = 'select',
      values,
      ignore = false,
      returning = false,
      single = false,
      sorting,
      range;
    const filters = [];
    const query = {
      select() {
        returning = true;
        return this;
      },
      insert(input) {
        operation = 'insert';
        values = Array.isArray(input) ? input : [input];
        return this;
      },
      upsert(input, options = {}) {
        operation = 'upsert';
        values = Array.isArray(input) ? input : [input];
        ignore = options.ignoreDuplicates;
        return this;
      },
      update(input) {
        operation = 'update';
        values = input;
        return this;
      },
      delete() {
        operation = 'delete';
        return this;
      },
      eq(key, value) {
        filters.push((row) => row[key] === value);
        return this;
      },
      is(key, value) {
        filters.push((row) => (row[key] ?? null) === value);
        return this;
      },
      lt(key, value) {
        filters.push((row) => row[key] < value);
        return this;
      },
      gte(key, value) {
        filters.push((row) => row[key] >= value);
        return this;
      },
      neq(key, value) {
        filters.push((row) => row[key] !== value);
        return this;
      },
      order(key) {
        sorting = key;
        return this;
      },
      range(from, to) {
        range = [from, to];
        return this;
      },
      maybeSingle() {
        single = true;
        return this;
      },
      async then(resolve, reject) {
        try {
          if (delay) await new Promise((done) => setTimeout(done, delay));
          const injected = beforeOperation?.({ table, operation, values });
          if (injected) return resolve({ data: null, error: injected });
          let result = [];
          if (operation === 'insert' || operation === 'upsert') {
            for (const value of values) {
              if (rows.has(value.id)) {
                if (ignore) continue;
                return resolve({ data: null, error: { code: '23505' } });
              }
            }
            for (const value of values) {
              if (ignore && rows.has(value.id)) continue;
              rows.set(value.id, copy(value));
              result.push(copy(value));
            }
          } else {
            for (const [id, row] of rows)
              if (filters.every((match) => match(row))) {
                if (operation === 'update') rows.set(id, { ...row, ...copy(values) });
                if (operation === 'delete') rows.delete(id);
                result.push(copy(operation === 'update' ? rows.get(id) : row));
              }
          }
          if (sorting)
            result.sort((left, right) =>
              left[sorting] < right[sorting] ? -1 : left[sorting] > right[sorting] ? 1 : 0,
            );
          if (range) result = result.slice(range[0], range[1] + 1);
          resolve({
            data: single ? result[0] || null : returning || operation === 'select' ? result : null,
            error: null,
          });
        } catch (error) {
          reject(error);
        }
      },
    };
    return query;
  }
  return { from, tables };
}
