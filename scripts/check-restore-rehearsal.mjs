import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

// Uses a fresh disposable database; never uses the operator's DATA_DIR or provider credentials.
const root=mkdtempSync(join(tmpdir(),"siteradar-restore-rehearsal-"));
const source=join(root,"source"), bundle=join(root,"bundle"), restored=join(root,"restored");
const run=(args, dataDir)=>{
  const result=spawnSync(process.execPath,args,{
    cwd:resolve("."), timeout:15000, encoding:"utf8",
    env:{...process.env, DATA_DIR:dataDir, SERPAPI_API_KEY:""},
  });
  if(result.error) throw result.error;
  assert.equal(result.status,0,result.stderr);
  return result.stdout.trim();
};
try {
  const key=run(["--input-type=module","-e",`
    import {db,saveProject,saveAudit} from "./server/db.ts";
    import {hashPassword} from "./server/passwords.ts";
    import {createReportKey} from "./server/client-reports.ts";
    import {saveSecret} from "./server/secrets.ts";
    import {exampleAudit} from "./server/test-audit.ts";
    const owner="fixture-owner";
    db.prepare("INSERT INTO users VALUES(?,?,?,?,?)").run(owner,"owner@fixture.test","Restore Fixture",await hashPassword("test-only-password"),exampleAudit.createdAt);
    const projectId=saveProject(owner,exampleAudit.config);
    saveAudit({...exampleAudit, ownerId:owner, projectId, synthetic:false});
    saveAudit({...exampleAudit, id:"unrelated-report", ownerId:"other-owner", projectId, synthetic:false});
    saveSecret(owner,"serpapi","fixture-only-credential");
    console.log(createReportKey(owner,projectId,"Test report").key);
    db.close();
  `],source);
  run(["scripts/sqlite-backup.mjs","backup",source,bundle],source);
  run(["scripts/sqlite-backup.mjs","verify",bundle],source);
  mkdirSync(restored,{mode:0o700});
  for (const file of ["siteradar.sqlite",".secrets-key"]) cpSync(join(bundle,file),join(restored,file));
  run(["--input-type=module","-e",`
    import assert from "node:assert/strict";
    import {db} from "./server/db.ts";
    import {verifyPassword} from "./server/passwords.ts";
    import {getSecret} from "./server/secrets.ts";
    import {readClientReport} from "./server/client-reports.ts";
    const row=db.prepare("SELECT password_hash FROM users WHERE email=?").get("owner@fixture.test");
    assert.equal(await verifyPassword("test-only-password",row.password_hash),true);
    assert.equal(await verifyPassword("wrong-password",row.password_hash),false);
    assert.equal(getSecret("fixture-owner","serpapi",false),"fixture-only-credential");
    assert.equal(getSecret("other-owner","serpapi",false),"");
    const report=readClientReport(process.argv[1]);
    assert.equal(report?.reports.length,1);
    assert.equal(report?.origin,"https://example.test");
    db.close();
  `,key],restored);
  console.log("Disposable restore verified: account password, owner-scoped report and encrypted integration credential.");
} finally {
  rmSync(root,{recursive:true,force:true});
}
