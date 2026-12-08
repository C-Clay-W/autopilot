/** 模拟系统文件管理器并保留实际路径校验，验证拒绝入口无法触发宿主选择。 */
import {it,expect,vi} from "vitest";
import {mkdtemp,writeFile,realpath} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createRevealHandler} from "../../../pages/api/workspaces/[workspaceId]/sessions/[sessionId]/reveal";
it("回环同源和真实归属均成立才定位归档，远程、异源、跨会话和逃逸均拒绝",async function verifyReveal(){
  const root=await mkdtemp(join(tmpdir(),"p4-reveal-"));
  await writeFile(join(root,"交付 结果.zip"),"zip");
  const select=vi.fn(async function capture(_path:string){});
  const handler=createRevealHandler(async function owned(workspace,session){
    if(workspace!=="project" || session!=="owned")throw Error("ownership");
    return {workspaceRoot:root} as never;
  },select);
  async function request(peer:string,origin:string,sessionId:string,file:string){
    let status=200;const res={setHeader(){},status(n:number){status=n;return res;},end(){},json(){}};
    await handler({method:"POST",query:{workspaceId:"project",sessionId},socket:{remoteAddress:peer},headers:{host:"localhost:3333",origin},body:{path:file}} as never,res as never);
    return status;
  }
  const origin="http://localhost:3333",file="交付 结果.zip";
  expect(await request("192.0.2.2",origin,"owned",file)).toBe(403);
  expect(await request("::1","https://outside.invalid","owned",file)).toBe(403);
  expect(await request("::1",origin,"foreign",file)).toBe(409);
  expect(await request("::1",origin,"owned","../escape.zip")).toBe(409);
  expect(select).not.toHaveBeenCalled();
  expect(await request("::1",origin,"owned",file)).toBe(200);
  expect(select).toHaveBeenCalledExactlyOnceWith(await realpath(join(root,file)));
});
