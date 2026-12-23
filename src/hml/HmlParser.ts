/**
 * 改进的HML解析器
 * 修复了组件过滤问题，支持更灵活的组件识别
 */

import { XMLParser } from 'fast-xml-parser';
import { Component, Meta, View, Document, ComponentPosition, RawHmlChild } from './types';
import type { EventConfig, Action, EventType, ActionType } from './eventTypes';
import { logger } from '../utils/Logger';
import { convertAttributeValue } from '../shared/componentPropertyTypes';
import { SharedStyleLibrary, findSharedStyle, mergeSharedStyleAttributes, resolveSharedStyle } from '../shared/sharedStyles';
import { loadSharedStyleLibrary } from '../shared/sharedStylesFile';
import { ProjectUtils } from '../utils/ProjectUtils';
import { PRESS_CONTAINER_TYPES } from '../shared/pressFeedback';

/**
 * 组件注册表 - 集中管理所有支持的组件类型
 */
class ComponentRegistry {
  private static readonly VALID_COMPONENTS = new Set([
    // HoneyGUI标准组件 (hg_前缀)
    'hg_button', 'hg_image', 'hg_input',
    'hg_checkbox', 'hg_radio', 'hg_progressbar', 'hg_slider',
    'hg_switch', 'hg_canvas', 'hg_list', 'hg_list_item', 'hg_grid', 'hg_tab',
    'hg_label', 'hg_glass',
    
    // 容器组件
    'hg_window', 'hg_dialog', 'hg_container', 'hg_view',
    // 粒子效果组件
    'hg_particle',
    // 蜂窝菜单组件
    'hg_menu_cellular'
  ]);

  static isValidComponent(name: string): boolean {
    return this.VALID_COMPONENTS.has(name) || name.startsWith('hg_') || name.startsWith('custom_');
  }

  static register(componentName: string): void {
    this.VALID_COMPONENTS.add(componentName);
  }
}

/**
 * HML解析器 (改进版本)
 * 使用 preserveOrder 模式保持 XML 元素的原始顺序
 */
export class HmlParser {
  private xmlParser: XMLParser;
  private xmlParserOrdered: XMLParser;
  private idCounter = 0;
  /** 当前文件中已被显式使用（或已生成）的 id 集合，用于确定性 id 生成时避免冲突 */
  private _usedIds: Set<string> = new Set();
  /** 每个标签名的自增序号，用于生成确定性 id（如 hg_label_auto_0） */
  private _autoIdCounters: Map<string, number> = new Map();
  /**
   * fallback id 的种子（通常为 sanitize 后的文件 basename）。
   * 无种子时 fallback id 只在文件内唯一；codegen 会用 component.id 命名
   * 各 {name}_ui.c 中的非 static C 全局变量，两个文件若生成相同的
   * fallback id（如都叫 hg_view_auto_0）会在链接期产生重复符号。
   * codegen 输出文件本就按 basename 命名（{name}_ui.c），basename 全局
   * 唯一是既有生态假设，因此以 basename 为种子即可保证全局唯一。
   */
  private _idSeed = '';

  constructor() {
    // 文本类属性，保留原始值（不 trim）
    const TEXT_PROPS = new Set(['text', 'placeholder']);
    
    // 属性值处理器：text/placeholder 保留原始值，其他属性 trim
    const attributeValueProcessor = (attrName: string, attrValue: string): string => {
      if (TEXT_PROPS.has(attrName)) {
        return attrValue; // 保留原始值，包括首尾空格
      }
      return attrValue.trim();
    };

    // 普通解析器（用于 meta 等不需要保持顺序的部分）
    this.xmlParser = new XMLParser({
      ignoreAttributes: false,
      attributeNamePrefix: '',
      textNodeName: '_text',
      parseAttributeValue: false,
      trimValues: false,  // 关闭全局 trim，由 attributeValueProcessor 精确控制
      attributeValueProcessor,
    });
    
    // 保持顺序的解析器（用于 view 中的组件）
    this.xmlParserOrdered = new XMLParser({
      ignoreAttributes: false,
      attributeNamePrefix: '',
      textNodeName: '_text',
      parseAttributeValue: false,
      trimValues: false,  // 关闭全局 trim，由 attributeValueProcessor 精确控制
      attributeValueProcessor,
      preserveOrder: true,  // 保持 XML 元素的原始顺序
      // 注释不丢弃：设计器不管理的内容要原样写回，见 types.ts RawHmlChild
      commentPropName: '#comment',
    });
  }

  // 当前 HML 文件路径（用于加载相对路径的 SVG 文件）
  private currentHmlPath: string = '';

  /** 本次解析的原始内容 */
  private _rawSource = '';
  /** 本次解析使用的共享样式库；undefined 表示不展开样式 */
  private _styleLibrary?: SharedStyleLibrary;

  /**
   * 解析HML内容
   * @param content HML 文件内容
   * @param hmlFilePath 可选，HML 文件路径（用于加载相对路径的 SVG 文件；
   *                    未显式提供 idSeed 时也用于派生 fallback id 种子）
   * @param options 可选项：
   *   - idSeed：fallback id 种子，显式传入时优先生效（传空字符串可强制无种子）；
   *     缺省时从 hmlFilePath 的 basename 派生；两者都没有则维持无种子行为
   *   - styleLibrary：工程共享样式（styles.json），把组件引用的样式属性合并进组件，
   *     组件自身属性优先。不给出时按 hmlFilePath 所在工程读取：样式可以带宽高，
   *     不展开就解析会让这些组件退回默认尺寸，任何「解析→改写→写回」的路径都会把尺寸写坏
   */
  parse(content: string, hmlFilePath?: string, options?: { idSeed?: string; styleLibrary?: SharedStyleLibrary }): Document {
    try {
      this._styleLibrary = options?.styleLibrary
        ?? (hmlFilePath ? loadSharedStyleLibrary(ProjectUtils.findProjectRoot(hmlFilePath)).library : undefined);
      // 保存当前 HML 路径
      this.currentHmlPath = hmlFilePath || '';
      this._rawSource = content;

      // 重置确定性 id 生成状态，确保同一实例多次 parse 互不影响，
      // 且同一文件内容反复解析得到完全相同的 id 序列
      this.idCounter = 0;
      this._usedIds = new Set();
      this._autoIdCounters = new Map();
      this._idSeed = options?.idSeed !== undefined
        ? options.idSeed
        : HmlParser.deriveIdSeed(hmlFilePath);

      // 使用普通解析器获取 meta
      const parsed = this.xmlParser.parse(content);
      
      if (!parsed.hml) {
        throw new Error('Invalid HML: missing <hml> root element');
      }

      // 使用保持顺序的解析器解析 view（meta 也从这份结果取，才能保留未知子元素与注释）
      const parsedOrdered = this.xmlParserOrdered.parse(content);
      const hmlChildren = this._getOrderedChildren(parsedOrdered, 'hml');
      const metaElement = hmlChildren.find((item: any) => item.meta);
      const meta = this._parseMetaOrdered(metaElement?.meta || []);

      const view = this._parseViewOrdered(parsedOrdered, meta);

      // hml 根元素下 meta / view 之外的注释与未知元素
      const rawChildren = hmlChildren
        .filter((item: any) => !item.meta && !item.view)
        .map((item: any) => this._rawChildFromOrdered(item))
        .filter((child: RawHmlChild | undefined): child is RawHmlChild => child !== undefined);

      const rootIndex = parsedOrdered.findIndex((item: any) => item.hml);
      const headerComments = parsedOrdered
        .slice(0, rootIndex)
        .filter((item: any) => this._orderedTagName(item) === '#comment')
        .map((item: any) => this._rawChildFromOrdered(item))
        .filter((child: RawHmlChild | undefined): child is RawHmlChild => child !== undefined);

      return {
        meta,
        view,
        ...(headerComments.length > 0 ? { headerComments } : {}),
        ...(rawChildren.length > 0 ? { rawChildren } : {}),
      };
    } catch (error) {
      throw new Error(`HML parsing failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * 解析元数据（preserveOrder 结果）。
   *
   * 设计器真正使用的只有 project / author；其余子元素（title、description 这类
   * 纯文本元素和未知标签）按原文保存到 meta 的索引签名与 `_children` 顺序里，
   * 序列化时原样写回。只存字符串或普通对象，不参与任何逻辑，避免 title 之类的
   * 文本元素被当成对象处理。
   */
  private _parseMetaOrdered(metaChildren: any[]): Meta {
    const meta: Meta = {} as Meta;
    const ordered: Array<{ tag: string; xml: string }> = [];
    const comments: string[] = [];

    for (const item of Array.isArray(metaChildren) ? metaChildren : []) {
      const tagName = this._orderedTagName(item);
      if (!tagName) {
        continue;
      }
      if (tagName === '#comment') {
        comments.push(this._orderedText(item));
        continue;
      }
      const value = this._orderedElementToObject(item, tagName);
      if (!(tagName in meta)) {
        (meta as any)[tagName] = value;
      }
      ordered.push({ tag: tagName, xml: this._serializeOrderedElement(item, tagName) });
    }

    if (ordered.length > 0) {
      (meta as any)._children = ordered;
    }
    if (comments.length > 0) {
      (meta as any)._comments = comments;
    }
    return meta;
  }

  /**
   * preserveOrder 节点的标签名（排除 ':@' 属性对象；注释节点返回 '#comment'）。
   * 纯文本节点（标签之间的缩进 / 换行）返回 undefined——它们不是元素，
   * 否则会被当成未知标签逐个写回，产生 <_text /> 垃圾。
   */
  private _orderedTagName(item: any): string | undefined {
    if (!item || typeof item !== 'object') {
      return undefined;
    }
    if (Array.isArray(item['#comment'])) {
      return '#comment';
    }
    if (typeof item._text === 'string') {
      return undefined;
    }
    return Object.keys(item).find(key => key !== ':@');
  }

  /** 注释节点（或文本容器）的文本内容 */
  private _orderedText(item: any): string {
    const children = item?.['#comment'];
    if (!Array.isArray(children)) {
      return '';
    }
    return children
      .map((child: any) => (child && typeof child._text === 'string' ? child._text : ''))
      .join('');
  }

  /**
   * preserveOrder 元素转成普通对象（与旧的非 preserveOrder 结构一致）。
   * 纯文本元素（如 <title>abc</title>）返回字符串，带属性/子元素的返回对象。
   *
   * 文本节点必须攒齐后再判定：`<project>\n  <name>x</name>\n</project>` 的第一个
   * 子节点是缩进文本，遇文本即 return 会把其后的子元素整体丢掉（meta 的 project /
   * author 用子元素写法时整块内容会在保存后消失）。
   */
  private _orderedElementToObject(item: any, tagName: string): any {
    const attributes = this._normalizeAttributes(item[':@'] || {});
    const children = item[tagName];
    const result: Record<string, any> = { ...attributes };
    let textContent = '';
    let hasElementChild = false;

    if (Array.isArray(children)) {
      for (const child of children) {
        if (child && typeof child._text === 'string') {
          textContent += child._text;
          continue;
        }
        const childTag = this._orderedTagName(child);
        if (!childTag || childTag === '#comment') {
          continue;
        }
        hasElementChild = true;
        const value = this._orderedElementToObject(child, childTag);
        if (!(childTag in result)) {
          result[childTag] = value;
        }
      }
    }

    if (!hasElementChild) {
      if (Object.keys(result).length === 0) {
        return textContent;
      }
      // 缩进/换行不算内容，不能变成 _text 属性写回（serializer 会当成真实属性）
      if (textContent.trim() !== '') {
        result._text = textContent;
      }
    }
    return result;
  }

  /**
   * 把 preserveOrder 元素重新序列化为原文。
   * 未知元素设计器不解释其结构，按解析结果忠实重建（属性、子元素、文本、注释），
   * 与源文件的语义一致，格式上按设计器的缩进规则输出。
   */
  private _serializeOrderedElement(item: any, tagName: string): string {
    if (tagName === '#comment') {
      return `<!--${this._orderedText(item)}-->`;
    }
    const attributes = item[':@'] || {};
    const attrText = Object.keys(attributes)
      .filter(key => !key.startsWith('@_#text'))
      .map(key => ` ${key.replace(/^@_/, '')}="${this._escapeAttribute(String(attributes[key]))}"`)
      .join('');
    const children = item[tagName];
    if (!Array.isArray(children) || children.length === 0) {
      return `<${tagName}${attrText} />`;
    }
    if (children.length === 1 && typeof children[0]?._text === 'string') {
      return `<${tagName}${attrText}>${this._escapeText(children[0]._text)}</${tagName}>`;
    }
    const inner = children
      .map((child: any) => {
        if (child && typeof child._text === 'string') {
          return this._escapeText(child._text);
        }
        const childTag = this._orderedTagName(child);
        return childTag ? this._serializeOrderedElement(child, childTag) : '';
      })
      .join('');
    return `<${tagName}${attrText}>${inner}</${tagName}>`;
  }

  private _escapeAttribute(value: string): string {
    return value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/"/g, '&quot;');
  }

  private _escapeText(value: string): string {
    return value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  /** preserveOrder 节点 → 待写回的原始片段（注释 / 未知元素） */
  private _rawChildFromOrdered(item: any): RawHmlChild | undefined {
    const tagName = this._orderedTagName(item);
    if (!tagName) {
      return undefined;
    }
    const xml = this._serializeOrderedElement(item, tagName);
    return tagName === '#comment' ? { kind: 'comment', xml } : { kind: 'element', xml };
  }

  /** 取 element 下 preserveOrder 的子节点数组 */
  private _getOrderedChildren(parsedOrdered: any[], tagName: string): any[] {
    if (!Array.isArray(parsedOrdered)) {
      return [];
    }
    const holder = parsedOrdered.find((item: any) => item && item[tagName]);
    const children = holder?.[tagName];
    return Array.isArray(children) ? children : [];
  }

  /**
   * 解析视图（保持顺序版本）
   * preserveOrder 模式下的数据结构是数组形式
   */
  private _parseViewOrdered(parsedOrdered: any[], meta: Meta): View {
    const componentMap = new Map<string, Component>();

    // 找到 hml 元素
    const hmlElement = parsedOrdered.find((item: any) => item.hml);
    if (!hmlElement || !hmlElement.hml) {
      return { components: [] };
    }

    // 找到 view 元素
    const viewElement = hmlElement.hml.find((item: any) => item.view);
    if (!viewElement || !viewElement.view) {
      return { components: [] };
    }

    // 先预扫描整棵树，收集所有显式声明的 id，
    // 避免后续为无 id 组件生成的确定性 id 与文件中后出现的显式 id 冲突（导致误合并）
    this._collectExplicitIds(viewElement.view);

    // 解析 view 中的组件（保持顺序）
    this._parseChildrenOrdered(viewElement.view, componentMap, undefined);

    // 按层级排序组件（同级组件按 zIndex 排序）
    const sortedComponents = this._sortComponentsByZIndex(Array.from(componentMap.values()));

    const rawChildren = this._collectRawChildren(viewElement.view);

    return rawChildren.length > 0
      ? { components: sortedComponents, rawChildren }
      : { components: sortedComponents };
  }

  /**
   * 按层级排序组件（同级组件按 zIndex 排序）
   */
  private _sortComponentsByZIndex(components: Component[]): Component[] {
    // 按父组件分组
    const grouped = new Map<string | null | undefined, Component[]>();
    for (const comp of components) {
      const key = comp.parent || null;
      if (!grouped.has(key)) {
        grouped.set(key, []);
      }
      grouped.get(key)!.push(comp);
    }

    // 对每组同级组件按 zIndex 排序
    for (const [_, siblings] of grouped) {
      siblings.sort((a, b) => {
        const zIndexA = typeof a.zIndex === 'number' ? a.zIndex : 0;
        const zIndexB = typeof b.zIndex === 'number' ? b.zIndex : 0;
        return zIndexA - zIndexB;
      });
    }

    // 重新构建数组（保持层级结构）
    const result: Component[] = [];
    const addComponentAndChildren = (comp: Component) => {
      result.push(comp);
      if (comp.children) {
        for (const childId of comp.children) {
          const child = components.find(c => c.id === childId);
          if (child) {
            addComponentAndChildren(child);
          }
        }
      }
    };

    // 从根组件开始
    const roots = grouped.get(null) || [];
    for (const root of roots) {
      addComponentAndChildren(root);
    }

    return result;
  }

  /**
   * 规范化属性名（移除 preserveOrder 模式下的 @_ 前缀）
   */
  private _normalizeAttributes(rawAttributes: Record<string, any>): Record<string, any> {
    const normalized: Record<string, any> = {};
    
    for (const key of Object.keys(rawAttributes)) {
      // 移除 @_ 前缀
      const normalizedKey = key.startsWith('@_') ? key.substring(2) : key;
      normalized[normalizedKey] = rawAttributes[key];
    }
    
    return normalized;
  }

  /**
   * 预扫描：递归收集整棵组件树中所有显式声明的 id（preserveOrder 结构）
   * 必须在生成任何确定性 id 之前完成，避免自动 id 与文件中后出现的显式 id 冲突
   */
  private _collectExplicitIds(elements: any[]): void {
    if (!Array.isArray(elements)) {
      return;
    }

    elements.forEach((element: any) => {
      const tagName = Object.keys(element).find(key => key !== ':@');
      if (!tagName) return;

      if (!ComponentRegistry.isValidComponent(tagName)) {
        return;
      }

      const rawAttributes = element[':@'] || {};
      const attributes = this._normalizeAttributes(rawAttributes);

      if (attributes.id) {
        this._usedIds.add(String(attributes.id));
      }

      const children = element[tagName] || [];
      this._collectExplicitIds(children);
    });
  }

  /**
   * 解析子组件（保持顺序版本）
   * preserveOrder 模式下，子元素是数组，每个元素是 { tagName: [...children], ':@': { '@_attrName': value } }
   */
  private _parseChildrenOrdered(
    elements: any[],
    componentMap: Map<string, Component>,
    parentId: string | undefined,
    rawChildren?: RawHmlChild[]
  ): string[] {
    const childIds: string[] = [];
    let listItemIndex = 0;

    if (!Array.isArray(elements)) {
      return childIds;
    }

    elements.forEach((element: any) => {
      // 获取标签名（排除 :@ 属性对象）
      const tagName = this._orderedTagName(element);
      if (!tagName) return;

      // 注释与未知标签：原样保留，序列化时写回（events 等结构性节点由事件配置处理）
      if (tagName === '#comment' || (!ComponentRegistry.isValidComponent(tagName) && tagName !== 'events')) {
        const raw = this._rawChildFromOrdered(element);
        if (raw && rawChildren) {
          rawChildren.push(raw);
        }
        return;
      }

      // 跳过非组件元素
      if (!ComponentRegistry.isValidComponent(tagName) || tagName === 'events') {
        return;
      }

      // 获取属性（preserveOrder 模式下属性名有 @_ 前缀）
      const rawAttributes = element[':@'] || {};
      const attributes = this._normalizeAttributes(rawAttributes);
      const children = element[tagName] || [];

      // 解析组件
      const component = this._parseComponentOrdered(tagName, attributes, children, componentMap, parentId);
      
      // 对于 hg_list 的 hg_list_item 子组件，自动分配 index
      if (parentId) {
        const parent = componentMap.get(parentId);
        if (parent?.type === 'hg_list' && component.type === 'hg_list_item') {
          if (component.data && component.data.index === undefined) {
            component.data.index = listItemIndex;
          }
          listItemIndex++;
        }
      }

      childIds.push(component.id);
    });

    return childIds;
  }

  /**
   * 解析单个组件（保持顺序版本）
   */
  private _parseComponentOrdered(
    tagName: string,
    attributes: Record<string, any>,
    children: any[],
    componentMap: Map<string, Component>,
    parentId?: string
  ): Component {
    const componentId = attributes.id || this._generateId(tagName);

    // 检查是否已存在
    if (componentMap.has(componentId)) {
      return componentMap.get(componentId)!;
    }

    // 共享样式：引用保留在组件上，样式属性先合并成标签属性（标签上已有的优先），
    // 再走下面同一套归类与类型转换，与手写在标签上的值完全一致
    const styleName = typeof attributes.styleName === 'string' ? attributes.styleName.trim() : '';
    attributes = mergeSharedStyleAttributes(
      attributes,
      resolveSharedStyle(findSharedStyle(this._styleLibrary, styleName), tagName),
    );

    // 解析位置和尺寸
    const position: ComponentPosition = {
      x: parseInt(attributes.x || '0'),
      y: parseInt(attributes.y || '0'),
      width: parseInt(attributes.width || '100'),
      height: parseInt(attributes.height || '40')
    };

    // 分离属性
    const { style, data, events } = this._categorizeAttributes(attributes, tagName);

    // 应用默认值（针对 list 控件）
    if (tagName === 'hg_list') {
      this._applyListDefaults(style, data);
    }

    // 对于 hg_canvas，加载 SVG 文件内容
    if (tagName === 'hg_canvas' && data.svgFile && this.currentHmlPath) {
      this._loadCanvasSvgContent(data);
    }

    // 解析事件配置
    const { eventConfigs, trailingRaw } = this._parseEventConfigsOrdered(children);

    // 创建组件
    const component: Component = {
      id: componentId,
      type: tagName,
      name: attributes.name || componentId,
      position,
      ...(styleName ? { styleName } : {}),
      style,
      data,
      events,
      eventConfigs,
      children: [],
      parent: parentId || null,
      visible: attributes.visible !== 'false',
      enabled: attributes.enabled !== 'false',
      locked: attributes.locked === 'true',
      showOverflow: attributes.showOverflow === 'true',
      zIndex: parseInt(attributes.zIndex || '0')
    };

    // 添加到映射
    componentMap.set(componentId, component);

    // 递归解析子组件（保持顺序）；子标签里的注释与未知标签原样保留
    const rawChildren: RawHmlChild[] = [];
    component.children = this._parseChildrenOrdered(children, componentMap, componentId, rawChildren);
    rawChildren.push(...trailingRaw);
    if (rawChildren.length > 0) {
      component.rawChildren = rawChildren;
    }

    // 对于 hg_list 组件，按 y/x 坐标排序子组件（hg_list_item），并修正位置
    if (tagName === 'hg_list' && component.children && component.children.length > 0) {
      // 只处理 hg_list_item 类型的子组件
      const listItemComponents = component.children
        .map(childId => componentMap.get(childId))
        .filter(child => child !== undefined && child.type === 'hg_list_item') as Component[];
      
      if (listItemComponents.length > 0) {
        const direction = style?.direction || data?.direction || 'VERTICAL';
        const isVertical = direction === 'VERTICAL';
        
        // 先按位置排序
        listItemComponents.sort((a, b) => {
          if (isVertical) {
            return a.position.y - b.position.y;
          } else {
            return a.position.x - b.position.x;
          }
        });
        
        // 获取 list 的布局属性
        const itemWidth = parseInt(style?.itemWidth) || 100;
        const itemHeight = parseInt(style?.itemHeight) || 100;
        const space = parseInt(style?.space) || 0;
        
        // 重新计算每个 list_item 的位置和尺寸
        listItemComponents.forEach((child, idx) => {
          // 更新 index
          if (child.data) {
            child.data.index = idx;
          } else {
            child.data = { index: idx };
          }
          
          // 根据 direction、itemWidth、itemHeight、space 计算正确的位置
          if (isVertical) {
            child.position.x = 0;
            child.position.y = idx * (itemHeight + space);
            child.position.width = itemWidth;
            child.position.height = itemHeight;
          } else {
            child.position.x = idx * (itemWidth + space);
            child.position.y = 0;
            child.position.width = itemWidth;
            child.position.height = itemHeight;
          }
        });
        
        // 重新排列 children 数组：先放排序后的 list_item，再放其他子组件
        const otherChildren = component.children.filter(childId => {
          const child = componentMap.get(childId);
          return child && child.type !== 'hg_list_item';
        });
        component.children = [...listItemComponents.map(c => c.id), ...otherChildren];
      }
    }

    return component;
  }

  /** 收集元素列表中的注释与未知标签（保持原顺序） */
  private _collectRawChildren(elements: any[]): RawHmlChild[] {
    const rawChildren: RawHmlChild[] = [];
    if (!Array.isArray(elements)) {
      return rawChildren;
    }
    for (const element of elements) {
      const tagName = this._orderedTagName(element);
      if (!tagName) {
        continue;
      }
      if (tagName === '#comment' || !ComponentRegistry.isValidComponent(tagName)) {
        const raw = this._rawChildFromOrdered(element);
        if (raw) {
          rawChildren.push(raw);
        }
      }
    }
    return rawChildren;
  }

  /** <event> / <action> 中由设计器管理的属性，其余的存入 extraAttributes */
  private static readonly EVENT_ATTRIBUTES: ReadonlySet<string> = new Set([
    'type', 'message', 'handler', 'checkReleaseArea', 'keyName',
  ]);
  private static readonly ACTION_ATTRIBUTES: ReadonlySet<string> = new Set([
    'type', 'target', 'message', 'functionName', 'switchOutStyle', 'switchInStyle', 'timerTargets',
  ]);

  private _collectExtraAttributes(
    attributes: Record<string, any>,
    knownAttributes: ReadonlySet<string>,
  ): Record<string, string> | undefined {
    const extra = Object.entries(attributes)
      .filter(([name]) => !knownAttributes.has(name))
      .map(([name, value]) => [name, String(value)]);
    return extra.length > 0 ? Object.fromEntries(extra) : undefined;
  }

  /**
   * 解析事件配置（保持顺序版本）。
   * 注释与未知标签挂在其后的事件 / 动作上；<events> 末尾的放在 trailingRaw 中返回。
   */
  private _parseEventConfigsOrdered(
    children: any[],
  ): { eventConfigs: EventConfig[] | undefined; trailingRaw: RawHmlChild[] } {
    const none = { eventConfigs: undefined, trailingRaw: [] };
    if (!Array.isArray(children)) return none;

    // 找到 events 元素
    const eventsElement = children.find((item: any) => item.events);
    if (!eventsElement || !eventsElement.events) return none;

    const eventConfigs: EventConfig[] = [];
    const eventElements = eventsElement.events;

    if (!Array.isArray(eventElements)) return none;

    let pendingRaw: RawHmlChild[] = [];

    eventElements.forEach((eventEl: any) => {
      const rawAttrs = eventEl[':@'] || {};
      const attrs = this._normalizeAttributes(rawAttrs);
      const eventType = attrs.type as EventType;
      if (!eventEl.event || !eventType) {
        const raw = this._rawChildFromOrdered(eventEl);
        if (raw) pendingRaw.push(raw);
        return;
      }

      const eventConfig: EventConfig = {
        type: eventType,
        actions: [],
      };

      if (pendingRaw.length > 0) {
        eventConfig.leadingRaw = pendingRaw;
        pendingRaw = [];
      }

      const extraAttributes = this._collectExtraAttributes(attrs, HmlParser.EVENT_ATTRIBUTES);
      if (extraAttributes) {
        eventConfig.extraAttributes = extraAttributes;
      }

      if (eventType === 'onMessage' && attrs.message) {
        eventConfig.message = attrs.message;
      }

      if (attrs.handler) {
        eventConfig.handler = attrs.handler;
      }

      // 解析 checkReleaseArea 属性（抬起区域检测）
      if (eventType === 'onTouchUp' && attrs.checkReleaseArea === 'true') {
        eventConfig.checkReleaseArea = true;
      }

      // 解析 keyName 属性（按键事件专用）
      if ((eventType === 'onKeyShortPress' || eventType === 'onKeyLongPress') && attrs.keyName) {
        eventConfig.keyName = attrs.keyName;
      }

      // 解析动作
      const actionElements = eventEl.event;
      if (Array.isArray(actionElements)) {
        let pendingActionRaw: RawHmlChild[] = [];

        actionElements.forEach((actionEl: any) => {
          if (!actionEl.action) {
            const raw = this._rawChildFromOrdered(actionEl);
            if (raw) pendingActionRaw.push(raw);
            return;
          }

          const rawActionAttrs = actionEl[':@'] || {};
          const actionAttrs = this._normalizeAttributes(rawActionAttrs);
          const action: Action = {
            type: actionAttrs.type as ActionType,
          };

          if (pendingActionRaw.length > 0) {
            action.leadingRaw = pendingActionRaw;
            pendingActionRaw = [];
          }

          const extraActionAttributes = this._collectExtraAttributes(actionAttrs, HmlParser.ACTION_ATTRIBUTES);
          if (extraActionAttributes) {
            action.extraAttributes = extraActionAttributes;
          }

          if (actionAttrs.target) action.target = actionAttrs.target;
          if (actionAttrs.message) action.message = actionAttrs.message;
          if (actionAttrs.functionName) action.functionName = actionAttrs.functionName;
          if (actionAttrs.switchOutStyle) action.switchOutStyle = actionAttrs.switchOutStyle;
          if (actionAttrs.switchInStyle) action.switchInStyle = actionAttrs.switchInStyle;
          
          // 解析 controlTimer 的 timerTargets
          if (actionAttrs.timerTargets && typeof actionAttrs.timerTargets === 'string') {
            try {
              action.timerTargets = JSON.parse(actionAttrs.timerTargets);
            } catch (e) {
              console.warn(`Failed to parse timerTargets JSON: ${actionAttrs.timerTargets}`);
            }
          }

          eventConfig.actions.push(action);
        });

        if (pendingActionRaw.length > 0) {
          eventConfig.trailingRaw = pendingActionRaw;
        }
      }

      eventConfigs.push(eventConfig);
    });

    return {
      eventConfigs: eventConfigs.length > 0 ? eventConfigs : undefined,
      trailingRaw: pendingRaw.map(raw => ({ ...raw, inEvents: true })),
    };
  }

  /**
   * 应用 list 控件的默认值
   */
  private _applyListDefaults(style: Record<string, any>, data: Record<string, any>): void {
    // 样式默认值
    if (style.itemWidth === undefined) style.itemWidth = 100;
    if (style.itemHeight === undefined) style.itemHeight = 100;
    if (style.space === undefined) style.space = 0;
    if (style.direction === undefined) style.direction = 'VERTICAL';
    if (style.style === undefined) style.style = 'LIST_CLASSIC';

    // 数据默认值
    if (data.noteNum === undefined) data.noteNum = 5;

    // 通用属性默认值
    if (data.autoAlign === undefined) data.autoAlign = true;
    if (data.inertia === undefined) data.inertia = true;
    if (data.loop === undefined) data.loop = false;
    if (data.createBar === undefined) data.createBar = false;
    if (data.enableAreaDisplay === undefined) data.enableAreaDisplay = false;
    if (data.keepNoteAlive === undefined) data.keepNoteAlive = false;
  }

  /** _categorizeAttributes 判定为 style 的属性清单（共享样式合并时复用） */
  private static readonly STYLE_PROPERTIES: ReadonlySet<string> = new Set([
    'color', 'backgroundColor', 'fontWeight',
    'border', 'borderRadius', 'padding', 'margin',
    'overflow', 'title', 'titleBarHeight', 'titleBarColor',
    'radius', 'startAngle', 'endAngle', 'strokeWidth', 'strokeColor',
    'fillColor',
    'showBackground',
    'itemWidth', 'itemHeight', 'direction', 'style', 'space', 'cardStackLocation', 'circleRadius',
    'transform',
    'align', 'hAlign', 'vAlign', 'letterSpacing', 'lineSpacing', 'wordWrap', 'wordBreak',
    'useGradient', 'gradientType', 'gradientDirection', 'gradientBox',
    'glowEnabled', 'glowColor', 'glowOpacity', 'glowBlur',
    'shadowEnabled', 'shadowColor', 'shadowOpacity', 'shadowBlur',
    'shadowSpread', 'shadowDirection', 'shadowDistance',
    'opacity',
    'orientation',
  ]);

  /**
   * 分类属性到style、data、events
   */
  private _categorizeAttributes(attributes: any, tagName: string): {
    style: Record<string, any>;
    data: Record<string, any>;
    events: Record<string, any>;
  } {
    const style: Record<string, any> = {};
    const data: Record<string, any> = {};
    const events: Record<string, any> = {};

    // 与共享样式合并共用同一份清单（STYLE_PROPERTIES），避免两处归类不一致。
    // 字体属性不在其中：它们由 dataProps 优先接管，手写 HML 与原来行为一致。
    const styleProps = HmlParser.STYLE_PROPERTIES;

    // 需要转换为数字的属性
    const numericProps = new Set([
      'fontSize', 'borderRadius', 'padding', 'margin',
      'titleBarHeight', 'radius', 'startAngle', 'endAngle', 'strokeWidth',
      'itemWidth', 'itemHeight', 'space', 'opacity',
      'glowOpacity', 'glowBlur', 'shadowOpacity', 'shadowBlur', 'shadowSpread', 'shadowDistance'
    ]);

    const dataProps = new Set([
      'text', 'i18nKey', 'src', 'value', 'placeholder', 'options',
      'min', 'max', 'step', 'checked', 'selected',
      // 列表数据属性
      'noteNum',
      // 列表通用属性
      'autoAlign', 'inertia', 'loop', 'createBar', 'enableAreaDisplay', 'keepNoteAlive', 'offset', 'outScope',
      // 文本数据属性
      'fontFile', 'timeFormat',
      // 滚动文本属性
      'enableScroll', 'scrollDirection', 'scrollReverse', 'scrollStartOffset', 'scrollEndOffset', 'scrollInterval', 'scrollDuration',
      // 字体配置属性
      'fontType', 'renderMode', 'fontSize', 'characterSets',
      // hg_view 特有属性
      'residentMemory', 'animateStep',
      // hg_view 页面入场动画
      'entranceAnim', 'entranceDuration', 'entranceStagger', 'entranceBounce', 'entranceFade',
      // 组件级按下反馈
      'pressEffect',
      // 双态按钮属性
      'toggleMode', 'imageOn', 'imageOff', 'initialState', 'onCallback', 'offCallback',
      // hg_glass 特有属性
      'movable', 'click',
      // hg_canvas SVG 文件属性
      'svgFile',
      // hg_particle 粒子效果属性
      'particleEffect',
      // hg_image 图片属性
      'blendMode', 'fgColor', 'bgColor', 'highQuality', 'needClip', 'assetFormat',
      // 计时标签属性
      'isTimerLabel', 'timerType', 'timerFormat', 'timerInitialValue', 'timerAutoStart',
      // 定时器属性（新版）
      'timers',
      // 定时器属性（旧版，保留兼容）
      'timerEnabled', 'timerInterval', 'timerReload', 'timerMode', 'timerCallback', 
      'timerActions', 'timerDuration', 'timerStopOnComplete',
      // 蜂窝菜单属性
      'iconFolder', 'iconImages', 'iconSize', 'offsetX', 'offsetY', 'iconActions',
      // list 用户自定义 note_design 属性
      'useUserNoteDesign', 'userNoteDesignFunc',
      // hg_video 属性
      'autoPlay', 'frameRate', 'useMsv1',
    ]);

    const metaProps = new Set([
      'id', 'name', 'x', 'y', 'width', 'height',
      'visible', 'enabled', 'locked', 'zIndex', 'parent',
      'showOverflow',
      // 共享样式引用由 _parseComponentOrdered 单独处理，不落到 style / data
      'styleName'
    ]);

    Object.keys(attributes).forEach(key => {
      if (metaProps.has(key)) {
        return; // 跳过元属性
      }

      // 跳过组件类型属性（如 hg_button, hg_view 等），这些是冗余数据
      if (ComponentRegistry.isValidComponent(key)) {
        return;
      }

      // 按下反馈只挂在控件上：容器整块缩放没有意义，旧工程写在 hg_view 上的按属性直接丢弃
      if (key === 'pressEffect' && PRESS_CONTAINER_TYPES.includes(tagName)) {
        return;
      }

      if (dataProps.has(key)) {
        // dataProps 白名单优先（防止 onCallback 等被误判为事件）
        let value = attributes[key];
        // 根据共享组件定义做类型转换（boolean/number），不在定义中的属性保留字符串
        value = convertAttributeValue(tagName, key, value);

        // JSON 结构化数据反序列化（这些不是简单的标量类型转换）
        // characterSets 需要从 JSON 字符串解析为数组
        if (key === 'characterSets' && typeof value === 'string') {
          try { value = JSON.parse(value); } catch (e) { value = []; }
        }
        // timerActions 需要从 JSON 字符串解析为数组
        if (key === 'timerActions' && typeof value === 'string') {
          try { value = JSON.parse(value); } catch (e) { value = []; }
        }
        // timers 需要从 JSON 字符串解析为数组
        if (key === 'timers' && typeof value === 'string') {
          try { value = JSON.parse(value); } catch (e) { value = []; }
        }
        // iconImages 需要从 JSON 字符串解析为数组
        if (key === 'iconImages' && typeof value === 'string') {
          try { value = JSON.parse(value); } catch (e) { value = []; }
        }
        // iconActions 需要从 JSON 字符串解析为数组
        if (key === 'iconActions' && typeof value === 'string') {
          try { value = JSON.parse(value); } catch (e) { value = []; }
        }
        data[key] = value;
      } else if (key.startsWith('on')) {
        events[key] = attributes[key];
      } else if (styleProps.has(key)) {
        // 根据共享组件定义做类型转换（style 属性也可能是 boolean/number）
        let value = convertAttributeValue(tagName, key, attributes[key]);
        // 兼容：numericProps 中的属性如果不在共享定义中，仍然做数值转换
        if (numericProps.has(key) && typeof value === 'string') {
          const num = parseFloat(value);
          value = isNaN(num) ? value : num;
        }
        // transform 属性需要从 JSON 字符串解析为对象
        if (key === 'transform' && typeof value === 'string') {
          try {
            value = JSON.parse(value);
          } catch (e) {
            console.warn(`Failed to parse transform JSON: ${value}`);
          }
        }
        style[key] = value;
      } else {
        // 未知属性放入data
        let value = convertAttributeValue(tagName, key, attributes[key]);
        // gradientStops 需要从 JSON 字符串解析为数组
        if (key === 'gradientStops' && typeof value === 'string') {
          try {
            value = JSON.parse(value);
          } catch (e) {
            console.warn(`Failed to parse gradientStops JSON: ${value}`);
            value = [];
          }
        }
        // JSON 结构化数据反序列化

        // characterSets 需要从 JSON 字符串解析为数组
        if (key === 'characterSets' && typeof value === 'string') {
          try {
            value = JSON.parse(value);
          } catch (e) {
            console.warn(`Failed to parse characterSets JSON: ${value}`);
            value = [];
          }
        }
        // timerActions 需要从 JSON 字符串解析为数组
        if (key === 'timerActions' && typeof value === 'string') {
          try {
            value = JSON.parse(value);
          } catch (e) {
            console.warn(`Failed to parse timerActions JSON: ${value}`);
            value = [];
          }
        }
        data[key] = value;
      }
    });

    // 兼容旧版定时器格式：如果存在旧版字段但没有 timers 数组，自动转换。
    //
    // 【语义仲裁结论，勿改】此处**有意**只接受布尔 true、不接受字符串 'true'：
    // timerEnabled 不在共享属性定义中，convertAttributeValue 不做布尔转换，
    // 从 HML 属性解析出的恒为字符串 "true"，因此本分支对磁盘上的 legacy HML
    // 永远不命中——这与 codegen 的 legacy 分支（HoneyGuiCCodeGenerator:733、
    // CallbackFileGenerator:516 等处的 `timerEnabled === true`）行为一致：
    // 字符串形式的 legacy 定时器在 master 上从不生成任何 timer C 代码（实测
    // master 与本分支 codegen 输出逐字节对比确认）。若此处转换字符串形式，
    // 老项目"休眠"的定时器（含 switchView 跳转）会在用户未做任何编辑的情况下
    // 被重新 codegen 唤醒运行——这是行为回归。字符串形式 legacy 字段保持原样
    // 留在 data 中（序列化时原样写回，磁盘格式不变），导航图扫描也不采集其边。
    if (!data.timers && data.timerEnabled === true) {
      const timerMode = data.timerMode || 'custom';
      // 确定性 id（每组件至多一个 legacy timer，不会冲突）：
      // 避免 Date.now() 导致每次解析 timer.id 变化，进而使 codegen 回调名
      // （${component.id}_${timer.id}_cb）与导航图 edgeId 跨解析不稳定
      const timerId = 'timer_legacy';
      
      // legacy 数值/布尔字段同样以字符串形态出现（不在共享属性定义中），显式转换
      data.timers = [{
        id: timerId,
        name: timerMode === 'preset' ? '预设动作定时器' : '自定义定时器',
        enabled: true,
        interval: Number(data.timerInterval) || 1000,
        reload: data.timerReload !== false && data.timerReload !== 'false',
        mode: timerMode,
        actions: data.timerActions || [],
        callback: data.timerCallback,
        duration: Number(data.timerDuration) || 1000,
        stopOnComplete: data.timerStopOnComplete !== false && data.timerStopOnComplete !== 'false',
        delayStart: 0
      }];
      
      // 清除旧版字段
      delete data.timerEnabled;
      delete data.timerInterval;
      delete data.timerReload;
      delete data.timerMode;
      delete data.timerActions;
      delete data.timerCallback;
      delete data.timerDuration;
      delete data.timerStopOnComplete;
    }

    return { style, data, events };
  }

  /**
   * 生成确定性 id
   * 规则：按文件内解析顺序生成 `${idSeed}_${tagName}_auto_<序号>`（无种子时省略前缀）；
   * 若与该文件内已有 id（显式 id 或本次已生成的 id）冲突，则递增序号直至无冲突。
   * 只要文件内容与种子不变，同一文件反复解析得到的所有组件 id 完全相同；
   * 种子取自 basename（全局唯一的既有生态假设），保证 fallback id 跨文件不撞车。
   */
  private _generateId(prefix: string): string {
    const seededPrefix = this._idSeed ? `${this._idSeed}_${prefix}` : prefix;
    let counter = this._autoIdCounters.get(prefix) ?? 0;
    let candidate: string;

    do {
      candidate = `${seededPrefix}_auto_${counter}`;
      counter++;
    } while (this._usedIds.has(candidate));

    this._autoIdCounters.set(prefix, counter);
    this._usedIds.add(candidate);
    this.idCounter++;
    return candidate;
  }

  /**
   * 从 HML 文件路径派生 fallback id 种子：
   * 取 basename（不含扩展名），非字母数字字符转下划线；
   * 首字符为数字时补前导下划线（id 会成为 C 变量名，须是合法 C 标识符）。
   * 无路径时返回空串（维持无种子行为）。
   */
  static deriveIdSeed(hmlFilePath?: string): string {
    if (!hmlFilePath) {
      return '';
    }
    const base = hmlFilePath.replace(/\\/g, '/').split('/').pop() || '';
    const stem = base.replace(/\.[^.]*$/, '');
    let seed = stem.replace(/[^A-Za-z0-9]/g, '_');
    if (/^[0-9]/.test(seed)) {
      seed = `_${seed}`;
    }
    return seed;
  }

  /**
   * 加载 Canvas 组件的 SVG 文件内容
   * @param data 组件的 data 对象
   */
  private _loadCanvasSvgContent(data: Record<string, any>): void {
    if (!data.svgFile || !this.currentHmlPath) return;

    try {
      const fs = require('fs');
      const path = require('path');
      const hmlDir = path.dirname(this.currentHmlPath);
      const svgFilePath = path.join(hmlDir, data.svgFile);

      if (fs.existsSync(svgFilePath)) {
        data.svgContent = fs.readFileSync(svgFilePath, 'utf8');
        logger.debug(`[HmlParser] 加载 SVG 文件: ${svgFilePath}`);
      } else {
        logger.warn(`[HmlParser] SVG 文件不存在: ${svgFilePath}`);
      }
    } catch (error) {
      logger.error(`[HmlParser] 加载 SVG 文件失败: ${error}`);
    }
  }
}

// 导出组件注册表供外部使用
export { ComponentRegistry };
