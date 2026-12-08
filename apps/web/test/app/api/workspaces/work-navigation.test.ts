/** Work 项目导航的改名和只读文件入口，使用独立临时目录。 */
import {afterAll,beforeAll,expect,it,vi} from "vitest";
import {mkdtemp,realpath,writeFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {PATCH} from "@/app/api/workspaces/[workspaceId]/sessions/[sessionId]/route";
import {GET} from "@/app/api/workspaces/[workspaceId]/sessions/[sessionId]/files/route";

const state=vi.hoisted(function fixture(){return {root:"",readOnly:false,rename:vi.fn()};});
vi.mock("@/lib/workspace-host/web-workspace-session",function host(){return {
  async requireWorkspaceSession(project:string,id:string){
    if(project!=="p" || id!=="s")throw Object.assign(new Error(),{code:"WORKSPACE_SESSION_NOT_FOUND"});
    return {workspaceRoot:state.root,runtime:{sessions:{rename:state.rename},turns:{getState(){return {readOnlyReason:state.readOnly?"foreign_owner":undefined};}}}};
  },
  runWithWorkspaceRequestContext(_context:unknown,invoke:()=>Promise<Response>){return invoke();}
};});
const params={params:Promise.resolve({workspaceId:"p",sessionId:"s"})};
/** 构造本机同源请求，分别驱动真实 Route 和路径读取。 */
function rename(title:string){return PATCH(new Request("http://localhost/session",{method:"PATCH",headers:{origin:"http://localhost","content-type":"application/json"},body:JSON.stringify({title})}),params);}
beforeAll(async function prepare(){state.root=await realpath(await mkdtemp(path.join(tmpdir(),"work-p2-")));await writeFile(path.join(state.root,"a.md"),"受信正文");});
afterAll(async function clean(){await rm(path.join(state.root,"a.md"));const {rmdir}=await import("node:fs/promises");await rmdir(state.root);});
it("目录与文件响应读取真实项目，拒绝越界、其他会话及非本机",async function files(){
  async function get(url:string,sessionId="s"){return GET(new Request(url),{params:Promise.resolve({workspaceId:"p",sessionId})});}
  expect(await (await get("http://localhost/files")).json()).toMatchObject({entries:[{path:"a.md",directory:false}]});
  expect(await (await get("http://localhost/files?view=file&path=a.md")).json()).toEqual({path:"a.md",text:"受信正文"});
  expect((await get("http://localhost/files?view=file&path=../a.md")).status).toBe(400);
  expect((await get("http://localhost/files","foreign")).status).toBe(404);
  expect((await get("http://example.com/files")).status).toBe(403);
});
it("改名提交规范化名称，拒绝空标题及只读会话",async function titles(){
  expect((await rename("  分叉新名称  ")).ok).toBe(true);
  expect(state.rename).toHaveBeenCalledWith("s","分叉新名称");
  expect((await rename(" ")).status).toBe(400);
  state.readOnly=true;
  expect((await rename("禁止")).status).toBe(409);
  expect(state.rename).toHaveBeenCalledTimes(1);
});
