// The four PNG atlases share this seven-column layout.
const glyphs = [
    'scan', 'arrow-right', 'arrow-left', 'chevron-right', 'chevron-down', 'close',
    'refresh', 'receipt', 'user', 'users', 'store', 'bowl',
    'home', 'plus', 'minus', 'search', 'check', 'clock',
    'warning', 'image', 'play', 'pause', 'menu', 'history',
    'settings', 'table', 'download', 'edit', 'trash', 'share',
    'qr', 'filter', 'link', 'info', 'cart', 'chevron-up',
    'more',
];
const positions = new Map(glyphs.map((name, index) => [
    name, { left: -(index % 7) * 100, top: -Math.floor(index / 7) * 100 },
]));
positions.set('back', positions.get('arrow-left'));

Component({
    options: { virtualHost: true },
    properties: {
        name: {
            type: String,
            value: 'info',
            observer(name) { this.setData(positions.get(name) || positions.get('info')); },
        },
        tone: { type: String, value: 'ink' },
    },
    data: positions.get('info'),
});
