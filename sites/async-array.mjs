// Keep route callbacks sequential: they can enqueue writes in the same D1 batch.
export const asyncArray = {
  async map(values, callback) {
    const result = [];
    for (let i = 0; i < values.length; i++) result.push(await callback(values[i], i, values));
    return result;
  },
  async flatMap(values, callback) {
    return (await this.map(values, callback)).flat();
  },
  async forEach(values, callback) {
    await this.map(values, callback);
  },
  async filter(values, callback) {
    const result = [];
    for (let i = 0; i < values.length; i++)
      if (await callback(values[i], i, values)) result.push(values[i]);
    return result;
  },
  async find(values, callback) {
    for (let i = 0; i < values.length; i++)
      if (await callback(values[i], i, values)) return values[i];
  },
  async some(values, callback) {
    for (let i = 0; i < values.length; i++) if (await callback(values[i], i, values)) return true;
    return false;
  },
  async every(values, callback) {
    for (let i = 0; i < values.length; i++)
      if (!(await callback(values[i], i, values))) return false;
    return true;
  },
  async reduce(values, callback, ...initial) {
    let i = initial.length ? 0 : 1;
    let result = initial.length ? initial[0] : values[0];
    if (!values.length && !initial.length) throw new TypeError('Reduce of empty array');
    for (; i < values.length; i++) result = await callback(result, values[i], i, values);
    return result;
  },
};
