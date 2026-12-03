// Upstream-changed files that fork code imports (semantic inbound set).
// a = fork-added production files (scout-88dca109/fork-added-production-files.txt) plus the fork-owned areas;
// intersect the returned deps locally with `git diff --name-only <merge-base> <upstream>`.
MATCH (a:File)-[r:CodeRelation]->(b:File)
WHERE r.type = 'IMPORTS'
  AND (a.filePath IN ['<fork-added files>', ...]
       OR a.filePath STARTS WITH 'extensions/memory-core/src/'
       OR a.filePath STARTS WITH 'src/agents/subagents/'
       OR a.filePath STARTS WITH 'src/auto-reply/continuation/'
       OR a.filePath STARTS WITH 'src/agents/sovereign-prompts/')
  AND NOT a.filePath ENDS WITH '.test.ts'
  AND NOT b.filePath IN ['<fork-added files>', ...]
RETURN DISTINCT b.filePath AS dep
