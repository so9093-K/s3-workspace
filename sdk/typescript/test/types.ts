import type { WorkspaceClient } from '@s3-workspace/sdk';

export async function check(client: WorkspaceClient): Promise<void> {
  const page = await client.listEntries('local', { prefix: '' });
  // @ts-expect-error 접두사는 문자열이다.
  await client.listEntries('local', { prefix: 1 });
  for (const entry of page.entries) {
    if (entry.kind === 'object') await client.statObject('local', { key: entry.key });
    else {
      // @ts-expect-error 폴더는 객체 키를 제공하지 않는다.
      void entry.key;
      await client.listEntries('local', { prefix: entry.prefix });
    }
  }
}
