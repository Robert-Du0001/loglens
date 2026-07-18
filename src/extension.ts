import * as vscode from 'vscode';
import LogLensViewProvider from './LogLensViewProvider';

export function activate(context: vscode.ExtensionContext) {
    const provider = new LogLensViewProvider(context.extensionUri);
    
    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider('loglens.entries', provider)
    );

    let disposable = vscode.commands.registerCommand('loglens.openLog', async () => {
        await vscode.commands.executeCommand('loglens.entries.focus');
    });

    // 添加重载配置的命令
    let restartDisposable = vscode.commands.registerCommand('loglens.reload', async () => {
        // 在左下角状态栏显示一个带旋转动画的临时提示
        vscode.window.setStatusBarMessage('$(sync~spin) LogLens 正在重载配置文件...', 2000);
        
        try {
            // 触发配置文件扫描和初始化方法
            await provider.loadAllLogsAndInit();
            vscode.window.showInformationMessage('LogLens 服务重载配置成功！已重新扫描日志。');
        } catch (err) {
            vscode.window.showErrorMessage(`LogLens 重启失败: ${err}`);
        }
    });

    // 清屏
    let clearDisposable = vscode.commands.registerCommand('loglens.clear', () => {
        provider.clearScreen();
    });
    

    context.subscriptions.push(disposable);
    context.subscriptions.push(restartDisposable);
    context.subscriptions.push(clearDisposable);
}

export function deactivate() {}