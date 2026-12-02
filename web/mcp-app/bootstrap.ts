import { connectGraphApp } from '../mcp-app.ts';

// 先完成宿主握手，再加载和初始化 WebGL 绘图编辑器。
void connectGraphApp(async () => (await import('../main.ts')).graphEditor()).catch(error => {
  console.error('图表宿主连接失败', error);
  document.getElementById('app-status')!.textContent = '无法连接图表宿主。';
  document.getElementById('app-fallback')?.removeAttribute('hidden');
});
