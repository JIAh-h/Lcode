function render({ slot, config }) {
  const opacity = config.opacity ?? 35
  const blur = config.blur ?? 0
  const enabled = config.enabled ?? true
  if (slot === 'theme') return enabled ? { nodes: [], background: { key: 'wall', opacity: opacity / 100, blur } } : { nodes: [] }
  const controls = [
    { type: 'media', key: 'wall', label: '选择图片或视频' },
    { type: 'range', key: 'opacity', label: '不透明度 %', value: opacity, min: 0, max: 100 },
    { type: 'range', key: 'blur', label: '模糊 px', value: blur, min: 0, max: 30 },
    { type: 'toggle', key: 'enabled', label: '显示壁纸', value: enabled },
  ]
  return { nodes: slot === 'sidebar.bottom' ? [controls[0], controls[1], controls[3]] : controls }
}
