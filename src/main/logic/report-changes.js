// 来源变化检测（spec §7.6「已有草稿与过期提示」）：打开已有草稿或新生成周报返回前，
// 用本次的本地采集结果和草稿生成时固化的快照比较。纯函数，不改动任何草稿（包括已审核的版本）。

const usable = (draft) => Boolean(draft) && typeof draft.revision === 'string' && Array.isArray(draft.items);

const difference = (snapshot, current) => ({
  added: [...current].filter((hash) => !snapshot.has(hash)).length,
  removed: [...snapshot].filter((hash) => !current.has(hash)).length,
});

/**
 * 返回变化列表 [{ date, until?, repoId?, name?, kind, added?, removed? }]，按日期、仓库顺序：
 * - commits：某仓库当天的完整哈希集合和快照不同（added / removed 是数量）
 * - unknown：该仓库现在读取失败，无法确认变更（失败不当成删除）
 * - recovered：生成时读取失败，现在读到了
 * - repo-removed：快照里有、但已从设置里移除的仓库（周报里同一仓库合并成一条，until 是最后一天）
 * - repo-added：新加入设置的仓库，这一天的提交还没有进草稿（added 是数量）
 * - daily-revision（周报）：某天的日报版本和快照不同——新增、删除或改过
 * - daily-outdated（周报）：周报用的就是这一版日报，但本地采集比它新
 * collection 是 collectCommits 的结果；repos 是当前配置的仓库，传了才区分「已移除」和「读取失败」；
 * today 之后的日子不比。
 */
export function detectChanges(draft, collection, reportDrafts, today, repos = null) {
  if (!draft || draft.emptyReason || !Array.isArray(draft.items)) return [];
  const statuses = new Map((collection?.repos || []).map((repo) => [repo.id, repo]));
  const configured = Array.isArray(repos) ? new Map(repos.map((repo) => [repo.id, repo])) : null;
  const currentHashes = (date, repoId) => new Set(((collection?.byDate || {})[date] || [])
    .filter((commit) => commit.repoId === repoId).map((commit) => commit.hash));
  const changes = [];
  const removedSeen = new Map();

  // 快照里有、设置里已经没有的仓库：用户主动移除，不是读取失败
  const noteRemoved = (date, repoId) => {
    if (draft.type !== 'weekly') {
      changes.push({ date, repoId, kind: 'repo-removed' });
      return;
    }
    const seen = removedSeen.get(repoId);
    if (seen) {
      seen.until = date;
      return;
    }
    const entry = { date, repoId, kind: 'repo-removed' };
    removedSeen.set(repoId, entry);
    changes.push(entry);
  };
  // 设置里有、快照里没有的仓库：新加入的，有这一天的提交才提示
  const noteAdded = (date, snapshotRepoIds) => {
    for (const repo of configured.values()) {
      if (snapshotRepoIds.has(repo.id)) continue;
      const added = currentHashes(date, repo.id).size;
      if (added) changes.push({ date, repoId: repo.id, name: repo.name, kind: 'repo-added', added });
    }
  };

  // 比较某天某仓库：生成时的状态和哈希集合 → 现在的
  const compare = (date, repoId, snapshotStatus, snapshotHashes) => {
    if (configured && !configured.has(repoId)) {
      noteRemoved(date, repoId);
      return;
    }
    const status = statuses.get(repoId);
    if (!status || status.error) {
      if (snapshotStatus !== 'error') changes.push({ date, repoId, kind: 'unknown' });
      return;
    }
    if (snapshotStatus === 'error') {
      changes.push({ date, repoId, kind: 'recovered' });
      return;
    }
    // 快照状态是 ok 或 future：future 时快照的哈希为空，变成无提交就没有变化
    const { added, removed } = difference(snapshotHashes, currentHashes(date, repoId));
    if (added || removed) changes.push({ date, repoId, kind: 'commits', added, removed });
  };

  if (draft.type === 'daily') {
    if (draft.periodStart > today) return [];
    const snapshotRepos = draft.repos || [];
    for (const repo of snapshotRepos) {
      const snapshot = new Set(draft.commits.filter((commit) => commit.repoId === repo.id).map((commit) => commit.hash));
      compare(draft.periodStart, repo.id, repo.error ? 'error' : 'ok', snapshot);
    }
    if (configured) noteAdded(draft.periodStart, new Set(snapshotRepos.map((repo) => repo.id)));
    return changes;
  }

  for (const day of draft.days || []) {
    if (day.date > today) break;
    const entries = day.collection || [];
    for (const entry of entries) compare(day.date, entry.repoId, entry.status, new Set(entry.hashes));
    if (configured) noteAdded(day.date, new Set(entries.map((entry) => entry.repoId)));

    const stored = reportDrafts?.[`daily:${day.date}`];
    const daily = usable(stored) ? stored : null; // 旧结构（没有 items）的日报视同不存在
    if ((daily?.revision ?? null) !== day.dailyRevision) changes.push({ date: day.date, kind: 'daily-revision' });
    if (!daily || daily.revision !== day.dailyRevision) continue;

    // 周报用的就是这一版日报：本地采集里出现了它没有的提交，提示先核对或更新日报
    for (const entry of entries) {
      const status = statuses.get(entry.repoId);
      if (entry.status === 'error' || !status || status.error) continue;
      const snapshot = new Set(daily.commits.filter((commit) => commit.repoId === entry.repoId).map((commit) => commit.hash));
      if ([...currentHashes(day.date, entry.repoId)].some((hash) => !snapshot.has(hash))) {
        changes.push({ date: day.date, repoId: entry.repoId, kind: 'daily-outdated' });
      }
    }
  }
  return changes;
}
