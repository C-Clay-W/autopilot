// 为右栏源文件按扩展名选择语法，高亮器总是转义源码中的 HTML。
import hljs from "highlight.js/lib/core";
import javascript from "highlight.js/lib/languages/javascript";
import typescript from "highlight.js/lib/languages/typescript";
import json from "highlight.js/lib/languages/json";
import css from "highlight.js/lib/languages/css";
import scss from "highlight.js/lib/languages/scss";
import less from "highlight.js/lib/languages/less";
import xml from "highlight.js/lib/languages/xml";
import python from "highlight.js/lib/languages/python";
import bash from "highlight.js/lib/languages/bash";
import powershell from "highlight.js/lib/languages/powershell";
import yaml from "highlight.js/lib/languages/yaml";
import ini from "highlight.js/lib/languages/ini";
import sql from "highlight.js/lib/languages/sql";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import makefile from "highlight.js/lib/languages/makefile";

for(const [name,grammar] of Object.entries({javascript,typescript,json,css,scss,less,xml,python,bash,powershell,yaml,ini,sql,dockerfile,makefile})){
  hljs.registerLanguage(name,grammar);
}

/** 只处理已登记语法，大文件仍可按固定行高用纯文本预览。 */
export function highlightWorkFile(path:string,text:string){
  if(text.length>256_000)return;
  const filename=path.split("/").at(-1)?.toLowerCase()??"";
  const extension=filename.split(".").at(-1)??"";
  const language=/^[cm]?tsx?$/.test(extension)?"typescript"
    :/^[cm]?jsx?$/.test(extension)?"javascript"
    :extension==="jsonc"?"json"
    :filename==="dockerfile" || filename==="makefile"?filename
    :hljs.getLanguage(extension)?extension:undefined;
  if(language)return hljs.highlight(text,{language,ignoreIllegals:true}).value;
}
