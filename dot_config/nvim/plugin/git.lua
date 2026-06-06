local gh = require('utils').gh
local map = require('utils').map

vim.pack.add({ gh('kdheepak/lazygit.nvim') })

map('n', '<leader>gg', '<cmd>LazyGit<cr>', { desc = 'lazygit' })
