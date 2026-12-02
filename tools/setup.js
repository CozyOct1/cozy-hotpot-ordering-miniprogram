const { constants, copyFileSync } = require('node:fs');
const { resolve } = require('node:path');

const root = resolve(__dirname, '..');
const localConfigs = [
    ['config/project.config.example.json', 'project.config.json'],
    ['config/runtime.example.js', 'miniprogram/utils/config.local.js'],
];

for (const [template, localConfig] of localConfigs) {
    try {
        copyFileSync(resolve(root, template), resolve(root, localConfig), constants.COPYFILE_EXCL);
        console.log('已生成 ' + localConfig);
    } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        console.log('已保留 ' + localConfig);
    }
}
