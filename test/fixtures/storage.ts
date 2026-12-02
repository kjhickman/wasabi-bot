export function durableStorage() {
  const values = new Map<string, string>();
  let alarm: number | null = null;
  return {
    kv: {
      get<T>(key: string): T | undefined {
        const value = values.get(key);
        return value === undefined ? undefined : (JSON.parse(value) as T);
      },
      put(key: string, value: unknown) {
        values.set(key, JSON.stringify(value));
      },
    } as unknown as SyncKvStorage,
    async getAlarm() {
      return alarm;
    },
    async setAlarm(time: number | Date) {
      alarm = typeof time === 'number' ? time : time.getTime();
    },
    async deleteAlarm() {
      alarm = null;
    },
  };
}
