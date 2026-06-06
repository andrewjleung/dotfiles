local gh = require('utils').gh

vim.pack.add({
    gh('xvzc/chezmoi.nvim'),
})

require('chezmoi').setup({})
