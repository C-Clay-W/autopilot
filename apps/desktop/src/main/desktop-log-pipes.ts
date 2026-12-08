// Electron 主进程可比启动终端活得更久，只处理标准日志流读端已经退出的情况。
export function guardDesktopLogPipes():void {
  for(const stream of [process.stdout,process.stderr]){
    stream.on("error",function logStreamFailed(error:NodeJS.ErrnoException){
      if(error.code!=="EPIPE" && stream.listenerCount("error")===1)throw error;
    });
  }
}
