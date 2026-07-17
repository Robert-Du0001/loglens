// The module 'vscode' contains the VS Code extensibility API
// Import the module and reference it with the alias vscode in your code below
import * as vscode from 'vscode';

// This method is called when your extension is activated
// Your extension is activated the very first time the command is executed
export function activate(context: vscode.ExtensionContext) {

	// 1. 创建一个名为 "LogLens" 的输出通道
	const logLensChannel = vscode.window.createOutputChannel("LogLens");

  // 2. 注册一个命令，方便我们手动触发打开它
  let disposable = vscode.commands.registerCommand('loglens.openLog', () => {
      // 向通道中写入两行测试文本
      logLensChannel.appendLine(`[${new Date().toLocaleTimeString()}] [INFO] LogLens 成功激活！`);
      logLensChannel.appendLine(`[${new Date().toLocaleTimeString()}] [SUCCESS] 正在等待监听项目日志...`);
      
      // 关键：将“输出”标签页显示出来，并自动切换到 LogLens 通道
      logLensChannel.show(true); 
  });

	context.subscriptions.push(disposable);
}

// This method is called when your extension is deactivated
export function deactivate() {}
