CREATE TABLE meta(k TEXT PRIMARY KEY,v TEXT NOT NULL);
CREATE TABLE revisions(
 seq INTEGER PRIMARY KEY,
 scope TEXT NOT NULL, id TEXT NOT NULL,rev INTEGER NOT NULL CHECK(rev>0),
 head INTEGER NOT NULL CHECK(head IN(0,1)),
 status TEXT NOT NULL,kind TEXT NOT NULL,topic TEXT,updated INTEGER NOT NULL,
 confidence REAL NOT NULL,hash TEXT NOT NULL,body TEXT NOT NULL,
 UNIQUE(scope,id,rev));
CREATE UNIQUE INDEX heads ON revisions(scope,id) WHERE head=1;
CREATE INDEX browsing ON revisions(scope,updated DESC,id) WHERE head=1;
CREATE INDEX by_status ON revisions(scope,status,kind,topic) WHERE head=1;
CREATE INDEX dedup ON revisions(scope,hash) WHERE head=1;
CREATE TABLE vectors(seq INTEGER PRIMARY KEY REFERENCES revisions(seq) ON DELETE CASCADE,scope TEXT NOT NULL,vector BLOB NOT NULL);
CREATE INDEX by_vector_scope ON vectors(scope);
CREATE TABLE rollup(scope TEXT,status TEXT,kind TEXT,n INTEGER,confidence REAL,PRIMARY KEY(scope,status,kind)) WITHOUT ROWID;
CREATE TABLE barrier(scope TEXT,id TEXT,rev INTEGER,PRIMARY KEY(scope,id)) WITHOUT ROWID;
CREATE TABLE denied(id TEXT PRIMARY KEY);
CREATE TABLE sources(id TEXT PRIMARY KEY,scope TEXT NOT NULL,sid TEXT NOT NULL,data TEXT NOT NULL);
CREATE TABLE refs(seq INTEGER REFERENCES revisions(seq) ON DELETE CASCADE,source TEXT,PRIMARY KEY(seq,source));
CREATE INDEX source_memories ON refs(source);
CREATE TABLE applied_ops(k TEXT PRIMARY KEY,digest TEXT NOT NULL,receipt TEXT NOT NULL);
CREATE TABLE tasks(id TEXT PRIMARY KEY,scope TEXT,sid TEXT,src TEXT REFERENCES sources(id),state TEXT,due INTEGER,attempt INTEGER DEFAULT 0,part INTEGER,data TEXT);
CREATE INDEX scheduled ON tasks(state,due);
CREATE TABLE requests(id TEXT PRIMARY KEY,task TEXT REFERENCES tasks(id),state TEXT,at INTEGER,receipt TEXT);
CREATE TABLE legacy(path TEXT PRIMARY KEY,sha TEXT NOT NULL,content BLOB);
CREATE TABLE reports(scope TEXT,sid TEXT,data TEXT,PRIMARY KEY(scope,sid));
CREATE TABLE sync(path TEXT PRIMARY KEY,digest TEXT,data TEXT);
CREATE VIRTUAL TABLE terms USING fts5(grams,content='',contentless_delete=1,detail=none);
CREATE TRIGGER head_on AFTER INSERT ON revisions WHEN new.head=1 BEGIN
 INSERT INTO rollup VALUES(new.scope,new.status,new.kind,1,new.confidence)
 ON CONFLICT(scope,status,kind) DO UPDATE SET n=n+1,confidence=confidence+new.confidence;
END;
CREATE TRIGGER head_off AFTER UPDATE OF head ON revisions WHEN new.head=0 AND old.head=1 BEGIN
 UPDATE rollup SET n=n-1,confidence=confidence-old.confidence
 WHERE scope=old.scope AND status=old.status AND kind=old.kind;
 DELETE FROM vectors WHERE seq=old.seq;
 DELETE FROM terms WHERE rowid=old.seq;
END;
PRAGMA user_version=3;
