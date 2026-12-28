CREATE INDEX browsing ON revisions(scope,updated DESC,id) WHERE head=1;
CREATE INDEX by_status ON revisions(scope,status,kind,topic) WHERE head=1;
CREATE INDEX dedup ON revisions(scope,hash) WHERE head=1;
