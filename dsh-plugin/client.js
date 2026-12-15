/**
 * HoneyDesigner（DSH Client 半边）
 *
 * 左侧栏面板列表里一行「HoneyDesigner」：点它让右列打开一个自己的面板（iframe 指向本机
 * 设计服务），然后把中间切回对话——设计器是右侧 dock，不是中央面板。
 *
 * 用自己的 tab 类型（kind 单页、非 multiple）而不是内置 browser：重复点击不会叠一堆
 * 同样的标签页，也没有地址栏。
 *
 * 另一个入口：插件详情页头部的「打开设计器」，只在本插件页渲染。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-honeygui-designer',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const PACKAGE_NAME = '@local/dsh-honeygui-designer';
    const TAB_ID = '@local/dsh-honeygui-designer/tab';
    const TAB_KIND = 'honeygui-designer';

    /** 最近一次取到的设计器地址；tab 体用它渲染 iframe */
    let designerUrl = null;
    /** 最近一次打开失败的原因；切面板会让组件重新挂载，所以放在模块里 */
    let openFailure = null;

    function Glyph(props) {
      const size = props && props.size ? props.size : 18;
      return h('svg', {
        viewBox: '0 0 24 24',
        width: size,
        height: size,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.7,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        style: { display: 'block' },
      },
        h('rect', { x: 3, y: 4, width: 18, height: 16, rx: 3 }),
        h('path', { d: 'M3 9h18' }),
        h('path', { d: 'M9 9v11' }),
        h('path', { d: 'M12.5 12.5l4 1.2-1.7 1.1 1.4 2.2-1.2.8-1.4-2.2-1.4 1z' }),
      );
    }

    /** 当前屏幕上的会话 id；Host 用它优先选该会话的工作目录当工程目录。 */
    function currentSessionId(ctx) {
      try {
        const key = ctx.get('uiSession')?.adapter?.current?.getSnapshot?.()?.key;
        return key ? String(key) : undefined;
      } catch {
        return undefined;
      }
    }

    async function fetchDesignerUrl(ctx) {
      const sessionId = currentSessionId(ctx);
      const endpoint = sessionId
        ? `/plugins/honeygui/url?session=${encodeURIComponent(sessionId)}`
        : '/plugins/honeygui/url';
      let reason = '设计服务没有响应';
      for (let attempt = 0; attempt < 6; attempt++) {
        try {
          const response = await fetch(endpoint, { cache: 'no-store' });
          if (response.ok) {
            const data = await response.json();
            if (data && data.ok && typeof data.url === 'string') {
              designerUrl = data.url;
              return { ok: true, url: data.url };
            }
            reason = (data && data.error) || '设计服务还在启动';
          } else {
            reason = `设计服务返回 ${response.status}`;
          }
        } catch (error) {
          reason = error && error.message ? String(error.message) : '设计服务不可达';
        }
        await new Promise(resolve => setTimeout(resolve, 350));
      }
      return { ok: false, reason };
    }

    /** 打开右侧设计器；kind 非 multiple，重复调用只会复用同一个标签页 */
    async function openDesigner(ctx) {
      const result = await fetchDesignerUrl(ctx);
      if (!result.ok) {
        return result;
      }
      try {
        ctx.sidebarRight.openTab(TAB_KIND);
        return { ok: true };
      } catch (error) {
        const message = error && error.message ? String(error.message) : String(error);
        if (message.includes('no session surface')) {
          return { ok: false, reason: '当前没有打开的会话' };
        }
        return { ok: false, reason: message };
      }
    }

    return {
      inject: ['slots', 'sidebarRight', 'sidebarRightTabs', 'layout'],
      apply(ctx) {
        // 自己的 tab 类型：单页，没有地址栏
        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: TAB_ID,
          kind: TAB_KIND,
          priority: 'extension',
          title: () => 'HoneyDesigner',
        }), 'honeygui: tab type');

        /** 面板标题 */
        function TabTitle() {
          return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
            h(Glyph, { size: 14 }), 'HoneyDesigner');
        }

        /** 面板体：iframe 指向本机设计服务 */
        function TabBody() {
          const [url, setUrl] = React.useState(designerUrl);
          React.useEffect(() => {
            if (url) {
              return;
            }
            // 页面刷新后模块状态会丢，这里再问一次 Host
            fetch('/plugins/honeygui/url', { cache: 'no-store' })
              .then(response => (response.ok ? response.json() : null))
              .then(data => {
                if (data && data.ok && typeof data.url === 'string') {
                  designerUrl = data.url;
                  setUrl(data.url);
                }
              })
              .catch(() => undefined);
          }, []);
          if (!url) {
            return h('div', {
              style: { display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', opacity: 0.7, fontSize: 13 },
            }, '正在加载设计器…');
          }
          return h('iframe', {
            src: url,
            title: 'HoneyDesigner',
            style: { width: '100%', height: '100%', border: '0', display: 'block', background: '#1e1e1e' },
          });
        }

        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: TAB_ID,
        }, TabBody)), 'honeygui: tab body');

        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab.title',
          key: TAB_ID,
        }, TabTitle)), 'honeygui: tab title');

        /** 左侧栏那一行的图标；size/active 由侧栏给 */
        function PanelIcon(props) {
          const size = props && typeof props.size === 'number' ? props.size : 16;
          return h(Glyph, { size });
        }

        /**
         * 点左侧栏那行会切到本面板。它不是设计器本身：切回对话、等会话挂上，
         * 再打开右侧设计器；失败才停在这里显示原因和重试。
         */
        function OpenPanel() {
          const [failed, setFailed] = React.useState(openFailure);
          const [attempt, setAttempt] = React.useState(0);

          React.useEffect(() => {
            if (openFailure) {
              setFailed(openFailure);
              return undefined;
            }
            // 右侧 dock 需要「会话已挂载」，所以先切回对话，等一帧再去开。
            ctx.layout.selectPanel(null);
            const timer = setTimeout(() => {
              openDesigner(ctx).then(result => {
                if (result.ok) {
                  openFailure = null;
                  return;
                }
                openFailure = result.reason || '设计服务不可用';
                ctx.layout.selectPanel('honeygui-designer');
              });
            }, 150);
            // 刻意不清理 timer：切回对话会卸载本组件，但打开流程必须继续。
            return () => {
              void timer;
            };
          }, [attempt]);

          if (failed) {
            return h('div', {
              style: {
                display: 'flex', flexDirection: 'column', alignItems: 'center',
                justifyContent: 'center', gap: 12, height: '100%', padding: 24,
              },
            },
              h('div', { style: { opacity: 0.8 } }, `设计器打开失败：${failed}`),
              h('button', {
                type: 'button',
                onClick: () => {
                  openFailure = null;
                  setFailed(null);
                  setAttempt(n => n + 1);
                },
              }, '重试'),
            );
          }

          return h('div', {
            style: { display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', opacity: 0.7, fontSize: 13 },
          }, '正在打开设计器…');
        }

        /** 插件详情页头部的按钮：只对我们自己的页面渲染 */
        function DetailAction(props) {
          const subject = props ? props.subject : undefined;
          const pkgName = subject && subject.pkg ? subject.pkg.name : undefined;
          if (pkgName !== PACKAGE_NAME) {
            return null;
          }
          const [busy, setBusy] = React.useState(false);
          const [error, setError] = React.useState(null);
          const open = async () => {
            setBusy(true);
            setError(null);
            try {
              const result = await openDesigner(ctx);
              if (!result.ok) {
                setError(result.reason);
              }
            } catch (failure) {
              setError(failure && failure.message ? String(failure.message) : '打开面板失败');
            } finally {
              setBusy(false);
            }
          };
          return h('button', {
            type: 'button',
            className: 'plugins-detail-action',
            onClick: open,
            disabled: busy,
            title: error ? `HoneyDesigner — ${error}` : 'HoneyDesigner',
          }, h('span', {
            style: { display: 'inline-flex', alignItems: 'center', gap: 6 },
          }, h(Glyph, { size: 14 }), error ? '设计器不可用' : '打开设计器'));
        }

        // 左侧栏面板列表的一行
        ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: 'honeygui-designer',
          order: 60,
          label: 'HoneyDesigner',
        }, PanelIcon)), 'honeygui: sidebar row');

        // 点那行后落到的中央面板：打开右侧设计器并切回对话
        ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: 'honeygui-designer',
        }, OpenPanel)), 'honeygui: opener panel');

        // 插件详情页入口
        ctx.effect(() => ctx.slots.inject('plugins.detail.actions', () => ctx.slots.register({
          name: 'plugins.detail.actions',
          id: 'honeygui-designer',
          order: 20,
          label: 'HoneyDesigner',
        }, DetailAction)), 'honeygui: plugin page action');
      },
    };
  },
});
