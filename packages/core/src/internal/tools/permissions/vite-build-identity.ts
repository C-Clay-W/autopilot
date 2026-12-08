// 只为能静态识别的 Vite 库构建计算项目授权身份，未知配置继续逐次确认。
import {parse,type Expression,type AnyNode} from "acorn";
import {createHash} from "node:crypto";
import {createReadStream} from "node:fs";
import {lstat,readFile,readdir,realpath} from "node:fs/promises";
import path from "node:path";

const buildFields:Record<string,readonly string[]>={
  "":["build"], build:["lib","rollupOptions"], "build.lib":["entry","formats","fileName","name"],
  "build.rollupOptions":["external","output"], "build.rollupOptions.output":["banner","preserveModules"],
};

/** 纯 external 谓词只允许标识符与字面包名比较及 startsWith 判断。 */
function predicate(node:AnyNode,id:string):boolean{
  if(node.type==="LogicalExpression" && (node.operator==="||" || node.operator==="&&"))return predicate(node.left,id) && predicate(node.right,id);
  if(node.type==="BinaryExpression" && node.operator==="===")return node.left.type==="Identifier" && node.left.name===id && node.right.type==="Literal" && typeof node.right.value==="string";
  return node.type==="CallExpression" && node.callee.type==="MemberExpression" && !node.callee.computed && node.callee.object.type==="Identifier"
    && node.callee.object.name===id && node.callee.property.type==="Identifier" && node.callee.property.name==="startsWith"
    && node.arguments.length===1 && node.arguments[0].type==="Literal" && typeof node.arguments[0].value==="string";
}

/** 按字段解释声明式字面量，不执行配置、插件、getter 或项目侧的辅助函数。 */
function knownValue(node:AnyNode,key:string,config:{resolve:boolean;entry?:string}):boolean{
  if(Object.prototype.hasOwnProperty.call(buildFields,key))return node.type==="ObjectExpression" && node.properties.every(function field(p){
    if(p.type!=="Property" || p.kind!=="init" || p.method || p.computed || p.shorthand)return false;
    const name=p.key.type==="Identifier"?p.key.name:p.key.type==="Literal"?String(p.key.value):"";
    return buildFields[key].includes(name) && knownValue(p.value,key?key+"."+name:name,config);
  });
  if(key==="build.lib.entry"){
    let value:AnyNode=node;
    if(node.type==="CallExpression"){
      if(!config.resolve || node.callee.type!=="Identifier" || node.callee.name!=="resolve" || node.arguments.length!==2)return false;
      const base=node.arguments[0];
      if(base.type!=="MemberExpression" || base.computed || base.property.type!=="Identifier" || base.property.name!=="dirname"
        || base.object.type!=="MetaProperty" || base.object.meta.name!=="import" || base.object.property.name!=="meta")return false;
      value=node.arguments[1];
    }
    if(value.type!=="Literal" || typeof value.value!=="string" || config.entry!==undefined)return false;
    config.entry=value.value;
    return /^(?:\.\/)?(?:[\w-]+\/)*[\w-]+\.[cm]?[jt]sx?$/.test(value.value);
  }
  if(key==="build.rollupOptions.external" && node.type==="ArrowFunctionExpression"){
    const param=node.params[0];
    return !node.async && node.params.length===1 && param.type==="Identifier" && predicate(node.body,param.name);
  }
  if(key==="build.lib.formats" || key==="build.rollupOptions.external")return node.type==="ArrayExpression" && node.elements.every(function literal(e){return e?.type==="Literal" && typeof e.value==="string";});
  if(key==="build.lib.fileName")return node.type==="Literal" && typeof node.value==="string" && /^[\w-]+$/.test(node.value);
  return node.type==="Literal" && (typeof node.value==="boolean" || typeof node.value==="string");
}

/** 解析 JS 兼容的配置语法；只接受 Vite 自身和 node:path 的固定命名导入。 */
function configEntry(source:string):string|undefined{
  const body=parse(source,{ecmaVersion:"latest",sourceType:"module"}).body;
  const defs=new Set<string>();
  let config:Expression|undefined;
  for(const statement of body){
    if(statement.type==="ImportDeclaration"){
      const name=statement.source.value==="vite"?"defineConfig":statement.source.value==="node:path"?"resolve":undefined;
      const spec=statement.specifiers[0];
      if(!name || statement.specifiers.length!==1 || spec.type!=="ImportSpecifier" || spec.imported.type!=="Identifier" || spec.imported.name!==name || spec.local.name!==name)return;
      defs.add(name);
    }else if(statement.type==="ExportDefaultDeclaration" && statement.declaration.type==="CallExpression"){
      const call=statement.declaration;
      if(call.callee.type!=="Identifier" || call.callee.name!=="defineConfig" || call.arguments.length!==1 || call.arguments[0].type==="SpreadElement")return;
      config=call.arguments[0];
    }else return;
  }
  const options:{resolve:boolean;entry?:string}={resolve:defs.has("resolve")};
  if(defs.has("defineConfig") && config && knownValue(config,"",options))return options.entry;
}

/** 流式读取已安装字节而非 mtime；不依赖锁文件替代已安装依赖。 */
async function fileDigest(file:string){
  const hash=createHash("sha256");
  for await(const chunk of createReadStream(file))hash.update(chunk);
  return hash.digest("hex");
}

/** 不跟随链接或动态辅助配置。只把配置/清单和安装树计入身份，普通组件内容不进入摘要。 */
export async function viteBuildIdentity(root:string,cwd:string,entry:string):Promise<string|undefined>{
  try{
    if(process.env.BROWSERSLIST_CONFIG || process.env.DOTENV_CONFIG_PATH || Object.keys(process.env).some(function override(k){return /^(?:ROLLDOWN_BINDING|NAPI_RS_NATIVE_LIBRARY|ESBUILD_BINARY_PATH|LD_PRELOAD|DYLD_INSERT_LIBRARIES)/i.test(k);}))return;
    const identity=createHash("sha256");
    const files=new Set<string>();
    let configCount=0,hasLock=false,bytes=0,entries=0;
    const installLock=path.resolve(path.dirname(entry),"../../.package-lock.json");
    const visitedConfigs=new Set<string>(),inheritedConfigs=new Set<string>();
    const configs=/^vite\.config\.(?:[cm]?[jt]s)$/i;
    /** 遍历有限树，目录项与内容分开核对，新增或替换依赖也会改变摘要。 */
    async function scan(dir:string,scope:"ancestors"|"project"|"installed"):Promise<void>{
      for(const item of await readdir(dir,{withFileTypes:true})){
        const name=item.name,file=path.join(dir,name);
        if(++entries>150000)throw Error();
        if(scope==="installed"){
          if(path.basename(dir)==="node_modules" && [".vite",".vite-temp"].includes(name))continue;
          if(item.isDirectory())await scan(file,scope);
          else if(item.isFile())files.add(file);
          else throw Error();
          continue;
        }
        if(name==="node_modules"){
          if(!item.isDirectory() || item.isSymbolicLink())throw Error();
          await scan(file,"installed");
          continue;
        }
        if(scope==="project" && name!==".git" && !(dir===cwd && name==="dist") && item.isDirectory()){
          await scan(file,"project");continue;
        }
        if(scope==="project" && item.isSymbolicLink())throw Error();
        if(/^\.postcssrc|^postcss\.config\.|^\.browserslistrc$|^browserslist\.config\./i.test(name))throw Error();
        if(dir===cwd && configs.test(name)){
          if(!item.isFile() || (await lstat(file)).size>65536)throw Error();
          const input=configEntry(await readFile(file,"utf8"));
          if(!input)throw Error();
          const source=path.resolve(cwd,input);
          if(await realpath(source)!==source || !(await lstat(source)).isFile())throw Error();
          identity.update(JSON.stringify(["entry",source]));
          configCount++;
        }
        if(configs.test(name) && dir===cwd || /^(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|tsconfig(?:\.[\w-]+)?\.json|jsconfig\.json|\.npmrc|\.env(?:\..*)?)$/i.test(name)){
          if(!item.isFile())throw Error();
          files.add(file);
          if(name==="package-lock.json" && (dir===root || dir===cwd))hasLock=true;
          if(name==="package.json" && Object.prototype.hasOwnProperty.call(JSON.parse(await readFile(file,"utf8")),"postcss"))throw Error();
          if(/^(?:ts|js)config.*\.json$/i.test(name)){
            // JSONC 中出现无法解释的继承、路径映射或插件时不签发记忆。
            visitedConfigs.add(file);
            const source=await readFile(file,"utf8");
            if(/\\u|["'](?:paths|baseUrl|plugins|typeRoots|rootDirs|jsxImportSource)["']\s*:/.test(source))throw Error();
            if(/["'](?:extends|references)["']\s*:/.test(source)){
              const config=JSON.parse(source);
              const refs:string[]=[];
              if(config.extends!==undefined)refs.push(config.extends);
              if(config.references!==undefined){
                if(!Array.isArray(config.references))throw Error();
                for(const ref of config.references)refs.push(ref.path);
              }
              for(const ref of refs){
                if(typeof ref!=="string" || !/^\.{1,2}\/.+\.json$/.test(ref))throw Error();
                inheritedConfigs.add(await realpath(path.resolve(dir,ref)));
              }
            }
          }
        }
      }
    }
    for(let dir=cwd;;dir=path.dirname(dir)){
      await scan(dir,dir===cwd?"project":"ancestors");
      if(dir===root)break;
      if(path.dirname(dir)===dir)return;
    }
    if(configCount!==1 || !hasLock || !files.has(installLock) || [...inheritedConfigs].some(function unverified(file){return !visitedConfigs.has(file);}))return;
    // 外层 Node 查找路径若还有安装树，无法证明所有可解析构建依赖均在授权范围。
    for(let dir=path.dirname(root);dir!==root;dir=path.dirname(dir)){
      if((await readdir(dir)).some(function outside(name){return /^(?:node_modules|package\.json|tsconfig\.json|jsconfig\.json|\.browserslistrc|\.postcssrc(?:\..*)?|postcss\.config\..*)$/i.test(name);}))return;
      if(dir===path.dirname(dir))break;
    }
    files.add(await realpath(process.execPath));files.add(entry);
    const sorted=[...files].sort();
    for(let i=0;i<sorted.length;i+=8){
      const batch=await Promise.all(sorted.slice(i,i+8).map(async function fingerprint(file){
        const st=await lstat(file);
        if(!st.isFile() || st.size>256*1024*1024 || (bytes+=st.size)>2*1024**3)throw Error();
        return [file,await fileDigest(file)];
      }));
      for(const pair of batch)identity.update(JSON.stringify(pair));
    }
    identity.update(JSON.stringify(Object.entries(process.env).filter(function setting([k]){return /^(?:NODE_|VITE_|ROLLDOWN_|BROWSERSLIST|PATH$)/i.test(k);}).sort()));
    return identity.digest("hex");
  }catch{return;}
}
