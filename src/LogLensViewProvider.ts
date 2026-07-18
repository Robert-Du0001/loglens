import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';

class LogLensViewProvider implements vscode.WebviewViewProvider {
    private _view?: vscode.WebviewView;

    // 💡 状态机：将所有数据缓存在 TS 后台，网页被销毁了数据也不会丢
    private _cachedFileList: Array<{name: string, path: string}> = [];
    private _cachedCurrentPath: string = '';
    private _cachedLines: string[] = [];
    private _cachedFilter: string = 'ALL'; // 缓存过滤状态

    constructor(private readonly _extensionUri: vscode.Uri) {}

    public async resolveWebviewView(
        webviewView: vscode.WebviewView,
        context: vscode.WebviewViewResolveContext,
        _token: vscode.CancellationToken,
    ) {
        this._view = webviewView;

        webviewView.webview.options = {
            enableScripts: true,
            // 限制只允许加载 src 目录下的资源
            localResourceRoots: [vscode.Uri.joinPath(this._extensionUri, 'media')]
        };

        // 强力常驻设置
        (webviewView as any).retainContextWhenHidden = true;

        webviewView.webview.html = await this.getWebviewContent(webviewView.webview, this._extensionUri);

        // 💡 监听前端发来的指令
        webviewView.webview.onDidReceiveMessage(async (message) => {
            switch (message.command) {
                case 'selectLogFile':
                    this.startTail(message.filePath);
                break;
                case 'saveFilter':
                    // 当前端切换过滤标签时，后台顺便帮它记下来
                    this._cachedFilter = message.filter;
                break;
                case 'ready':
                    // 网页一旦重新加载完成，会主动喊一句 "我准备好了"
                    // 后台直接把缓存里的内容瞬间秒发给它，完成完美复原！
                    this.restoreWebviewState();
                break;
                case 'openFile':
                    const logPathStr = message.path; // 例如 "/users/project/main.go:45" 或者 "main.go:45"
    
                    if (!logPathStr) { return; }

                    try {
                        // 1. 拆分文件路径和行号 (根据最后一个冒号拆分)
                        const lastColonIndex = logPathStr.lastIndexOf(':');
                        let filePath = logPathStr;
                        let lineNumber = 0;

                        if (lastColonIndex !== -1) {
                            filePath = logPathStr.substring(0, lastColonIndex);
                            const lineStr = logPathStr.substring(lastColonIndex + 1);
                            lineNumber = parseInt(lineStr, 10) - 1; // VS Code 的行号是从 0 开始算的，所以 -1
                            if (isNaN(lineNumber)) { lineNumber = 0; }
                        }

                        // 2. 如果是相对路径，尝试拼接当前工作区根目录
                        let fullPath = filePath;
                        if (!path.isAbsolute(filePath) && vscode.workspace.workspaceFolders) {
                            const rootPath = vscode.workspace.workspaceFolders[0].uri.fsPath;
                            fullPath = path.join(rootPath, filePath);
                        }

                        const fileUri = vscode.Uri.file(fullPath);

                        // 3. 调用 VS Code 核心命令打开文档并定位行号
                        vscode.workspace.openTextDocument(fileUri).then(doc => {
                            vscode.window.showTextDocument(doc, {
                                selection: new vscode.Range(
                                    new vscode.Position(lineNumber, 0),
                                    new vscode.Position(lineNumber, 0)
                                ),
                                preview: true // 以预览模式打开，避免污染用户的固定标签页
                            });
                        }, err => {
                            vscode.window.showErrorMessage(`无法打开文件: ${fullPath}`);
                        });

                    } catch (error) {
                        vscode.window.showErrorMessage(`处理跳转路径时出错: ${error}`);
                    }
                break;
                case 'reload': // 重载配置
                    vscode.commands.executeCommand('loglens.reload');
                break;
                case 'requestClear': // 清屏
                    this.clearScreen();
                break;
                case 'openRawFile': 
                    const filePath = message.filePath;
                    if (!filePath) { break; }

                    try {
                        const fileUri = vscode.Uri.file(filePath);
                        
                        // 直接在编辑器中打开该日志文件
                        vscode.workspace.openTextDocument(fileUri).then(doc => {
                            vscode.window.showTextDocument(doc, {
                                preview: true // 以预览模式打开，不污染用户的固定标签页
                            });
                        }, err => {
                            vscode.window.showErrorMessage(`无法打开日志文件: ${filePath}`);
                        });
                    } catch (error) {
                        vscode.window.showErrorMessage(`打开文件失败: ${error}`);
                    }
                break;
            }
        });

        // 首次打开：如果缓存是空的，才去重新搜索文件；如果有缓存，ready 事件会自动触发复原
        if (this._cachedFileList.length === 0) {
            this.loadAllLogsAndInit();
        }

        // 面板关闭后，关闭文件监听
        webviewView.onDidDispose(() => {
            if (this._cachedCurrentPath) {
                fs.unwatchFile(this._cachedCurrentPath);
                this._cachedCurrentPath = '';
            }
        });
    }

    /**
     * 当网页刷新或者切回来时，瞬间恢复之前的状态
     */
    private restoreWebviewState() {
        if (this._view && this._cachedCurrentPath) {
            this._view.webview.postMessage({
                command: 'init',
                lines: this._cachedLines,
                currentPath: this._cachedCurrentPath,
                fileList: this._cachedFileList,
                filter: this._cachedFilter // 把过滤级别也送回去
            });
        }
    }

    /**
     * 搜寻工作区所有日志文件（支持多重数组匹配）
     */
    public async loadAllLogsAndInit() {
        // 1. 获取配置
        const config = vscode.workspace.getConfiguration('logLens');
        const includeCfg = config.get<string | string[]>('include', ['**/*.log']);
        const excludeCfg = config.get<string | string[]>('exclude', ['**/node_modules/**']);

        // 2. 归一化：统一将 include 处理为数组
        const includePatterns = Array.isArray(includeCfg) ? includeCfg : [includeCfg];

        // 3. 归一化：将 exclude 数组组合为 VS Code 识别的复合花括号模式, 如 "{pattern1,pattern2}"
        let excludePattern: string | undefined;
        if (Array.isArray(excludeCfg)) {
            excludePattern = excludeCfg.length > 1 ? `{${excludeCfg.join(',')}}` : excludeCfg[0];
        } else {
            excludePattern = excludeCfg;
        }

        try {
            // 4. 并行执行所有 include 模式的搜索
            const searchPromises = includePatterns.map(pattern => 
                vscode.workspace.findFiles(pattern, excludePattern, 100)
            );
            const results = await Promise.all(searchPromises);

            // 5. 扁平化数组并去重（防止不同规则匹配到了同一个文件）
            const allUris = Array.from(
                new Map(results.flat().map(uri => [uri.fsPath, uri])).values()
            );

            // 6. 渲染与初始化
            if (allUris.length > 0) {
                this._cachedFileList = allUris.map(uri => ({
                    name: vscode.workspace.asRelativePath(uri),
                    path: uri.fsPath
                }));
                
                // 默认播放第一个文件
                this.startTail(this._cachedFileList[0].path);
            } else {
                this._view?.webview.postMessage({ command: 'empty' });
            }
        } catch (error) {
            vscode.window.showErrorMessage(`搜索日志文件失败: ${error}`);
        }
    }

    /**
     * 清屏
     */
    public clearScreen() {
        // 1. 清空后台维护的行缓存（防止刷新时复活）
        this._cachedLines = []; 
        
        // 2. 向前端 Webview 发送清屏指令
        this._view?.webview.postMessage({ command: 'clear' });
    }

    /**
     * 核心监听与流式读取（升级为更稳健的 watchFile 轮询版）
     */
    public async startTail(filePath: string) {
        // 1. 如果之前有监听器，先解除监听（注意：解绑 watchFile 需要用 unwatchFile）
        if (this._cachedCurrentPath) {
            fs.unwatchFile(this._cachedCurrentPath);
        }

        this._cachedCurrentPath = filePath;

        // 2. 初始化读取最后 1000 行，放入后台缓存
        try {
            const stats = fs.statSync(filePath);
            const readSize = Math.min(stats.size, 1024 * 1024); 
            const buffer = Buffer.alloc(readSize);
            const fd = fs.openSync(filePath, 'r');
            fs.readSync(fd, buffer, 0, readSize, stats.size - readSize);
            fs.closeSync(fd);

            this._cachedLines = buffer.toString('utf8').split(/\r?\n/).slice(-1000);
            
            // 实时把状态同步给当前网页
            this.restoreWebviewState();
        } catch (e) {
            console.error(e);
        }

        // 3. 实时追加监听：使用工业级稳健的 fs.watchFile
        let fileSize = fs.statSync(filePath).size;
        
        // interval: 200 表示每 200 毫秒（0.2秒）主动去盘查一次文件状态，极其灵敏且不占内存
        fs.watchFile(filePath, { interval: 200 }, (curr, prev) => {
            // curr 是当前文件状态，prev 是之前的状态
            if (curr.size > fileSize) {
                const stream = fs.createReadStream(filePath, { 
                    start: fileSize, 
                    end: curr.size - 1, 
                    encoding: 'utf8' 
                });
                
                stream.on('data', (chunk) => {
                    const newLines = chunk.toString().split(/\r?\n/).filter(line => line.trim().length > 0);
                    
                    // 追加到后台缓存，并保持 1000 行上限
                    this._cachedLines = this._cachedLines.concat(newLines);
                    if (this._cachedLines.length > 1000) {
                        this._cachedLines = this._cachedLines.slice(-1000);
                    }

                    // 推送给前端
                    this._view?.webview.postMessage({ command: 'append', lines: newLines });
                });
                
                fileSize = curr.size;
            } else if (curr.size < fileSize) {
                // 💡 额外赠送一个隐藏福利：如果日志文件被清空或切分（Size变小了）
                // 我们把缓存也清空，防止显示错乱
                fileSize = curr.size;
                this._cachedLines = [];
                this.restoreWebviewState();
            }
        });
    }

    private async getWebviewContent(webview: vscode.Webview, extensionUri: vscode.Uri): Promise<string> {
        const htmlPath = vscode.Uri.joinPath(extensionUri, 'media', 'view.html');

        try {
            // 读取本地 HTML 文件的二进制数据并转为字符串
            const rawHtmlBuffer = await vscode.workspace.fs.readFile(htmlPath);
            let htmlContent = Buffer.from(rawHtmlBuffer).toString('utf8');

            return htmlContent;
        } catch (error) {
            return `<h3>读取 Webview 模板失败: ${error}</h3>`;
        }
    }
}

export default LogLensViewProvider;