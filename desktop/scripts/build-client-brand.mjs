import fs from 'node:fs';
import path from 'node:path';
const productName = 'ChipGO';

// Transform shipped presentation strings, before the desktop copies or serves the
// upstream clients. Package names, API keys, CSS and user session data stay opaque.
export function productCopy(value) {
  return typeof value === 'string'
    ? value.replace(/(?<![\w/\\@.-])(?:DeepSeek Harness|ChipGO(?: Desktop)?|DSH|Harness)(?![\w/\\-])(?: Agent\b)?/g, 'ChipGO')
    : value;
}

function brandStrings(source) {
  return source.replace(/((?:(?:[\w$]+|"[^"\n]+"):\s*|const productTitle = )?)"((?:[^"\\\n]|\\.)*)"(?!\s*:)/gm,
    (line,prefix,value)=>{
      // General settings report the bundled Harness release, independent of the app.
      if (prefix.trim() === '"general.currentVersion":') {
        if (value.includes('DeepSeek Harness')) return line;
        if (value.startsWith('当前版本')) return prefix + '"DeepSeek Harness 版本 {version}"';
        if (value.startsWith('Current version')) return prefix + '"DeepSeek Harness version {version}"';
        return prefix + '"' + value.replace('{version}', 'DeepSeek Harness {version}') + '"';
      }
      if (prefix.trim()==='installGuideIdHint:') {
        value=/[\u4e00-\u9fff]/.test(value)
          ? '请输入插件的 npm 包名，例如 @作者/插件名。'
          : 'Enter the npm package name, for example @author/plugin.';
      } else if (prefix.trim()==='reasonStopProfile:') {
        value=/[\u4e00-\u9fff]/.test(value)
          ? '当前配置未启用热重载。请先停止正在使用该插件的 ChipGO 实例，再卸载插件。'
          : 'Hot reload is disabled. Stop the ChipGO instance using this plugin before uninstalling it.';
      }
      return prefix+'"'+productCopy(value).replace('（如其他 dsh web、桌面端）','')
        .replace(' (such as dsh web or the desktop app)','')+'"';
    });
}

export function brandClientCopy(source,name) {
  let result=brandStrings(source);
      // These renderers receive localized metadata from the Host.
      if (name==='dsh-client-ui-plugin-manager' || name==='dsh-client-ui-chat') {
        const anchor=name.endsWith('plugin-manager')?'function packageText(pkg, resolveText)':'function failureMessage(message, code, t)';
        const helper=productCopy.toString().replace('productCopy','chipgoDisplayText');
        if (!result.includes(anchor)) throw Error('Review the ChipGO branding adapter for '+name);
        result=result.replace(/function chipgoDisplayText\(value\) \{[^}]*\}\s*/,'')
          .replace(anchor,()=>helper+'\n\t\t'+anchor)
          .replace(/(?<!chipgoDisplayText\()resolveText\(((?:row|pkg)\.meta\.(?:title|description))\)/g,'chipgoDisplayText(resolveText($1))')
          .replace(/(?<!chipgoDisplayText\()deps\.resolveText\(bundle\.meta\.(?:title|description)\)/g,'chipgoDisplayText($&)')
          .replace(': error.diagnostic;',': chipgoDisplayText(error.diagnostic);')
          .replace('t("message.failure.auth") : message;', 't("message.failure.auth") : chipgoDisplayText(message);');
      }
  return result;
}

export function adaptClientBrand(desktop,check,assetsRoot=desktop) {
  const packages=path.join(desktop,'node_modules/@deepseek-ai');
  const adapt=(file,transform)=>{
    const source=fs.readFileSync(file,'utf8');
    const result=transform(source);
    if (result===source) return;
    if (check) throw Error('Rebuild ChipGO client branding: '+path.relative(desktop,file));
    fs.writeFileSync(file,result);
  };
  for (const name of fs.readdirSync(packages)) {
    if (!/^dsh-(?:experimental-)?client-(?:locale$|ui-)/.test(name)) continue;
    const file=path.join(packages,name,'lib/client.js');
    if (!fs.existsSync(file)) continue;
    adapt(file,source=>source.replaceAll('发消息或创建任务, / 调用指令, @ 文件或对话','发消息或创建任务，/ 调用指令，@ 文件或对话').replace(/`([^`$\\\n]+)`/g,(literal,value)=>'`'+productCopy(value)+'`'));
  }
  const dist=path.join(packages,'dsh-web-frontend/dist');
  adapt(path.join(dist,'index.html'),s=>s.replace(/<title>(?:DeepSeek Harness|ChipGO)<\/title>/,`<title>${productName}</title>`));
  adapt(path.join(dist,'manifest.webmanifest'),source=>{
    const manifest=JSON.parse(source);
    manifest.icons=['favicon.svg','favicon-dark.svg'].map(src=>({src,sizes:'any',type:'image/svg+xml'}));
    return JSON.stringify({...manifest,name:productName,short_name:productName},null,2)+'\n';
  });
  const icon = fs.readFileSync(path.join(assetsRoot,'assets/icon.svg'),'utf8');
  for (const name of ['favicon.svg','favicon-dark.svg']) adapt(path.join(dist,name),()=>icon);
}
