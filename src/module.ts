import { PanelPlugin } from '@grafana/data';
import { HouseOptions } from './types';
import { HousePanel } from './components/HousePanel';
import { LANGS, resolveLang, strings } from './i18n';

// 옵션 편집기 글자는 편집하는 사람의 Grafana 언어로 보여준다
const t = strings(resolveLang('auto'));

export const plugin = new PanelPlugin<HouseOptions>(HousePanel).setPanelOptions((builder) =>
  builder
    .addTextInput({
      path: 'title',
      name: t.optTitle,
      description: t.optTitleDesc,
      defaultValue: '',
    })
    .addSelect({
      path: 'language',
      name: t.optLang,
      description: t.optLangDesc,
      defaultValue: 'auto',
      settings: { options: LANGS },
    })
);
