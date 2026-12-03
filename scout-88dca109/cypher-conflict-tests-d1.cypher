// Depth-1 test importers of the conflicted production files (run on an EXACT index for the candidate).
// Replace the id list with scout-88dca109/conflicts.txt (ts files, minus tests and protocol.generated).
MATCH (t:File)-[r:CodeRelation]->(b:File)
WHERE r.type = 'IMPORTS' AND b.id IN ['File:<path>', ...]
WITH DISTINCT t, b
WHERE t.filePath ENDS WITH '.test.ts' OR t.filePath ENDS WITH '.test.tsx'
RETURN t.filePath AS test, b.filePath AS target
