# frozen_string_literal: true

# jekyll-relative-links 0.9.2 —— 仓库内置副本（verbatim 上游源码，未改逻辑）
#
# 为什么要内置：文档站的站内链接在源文件里写的是 `install.md` / `privacy.md`
# （GitHub 网页上可点），发布时必须由该插件改写成 `install.html` / `privacy.html`。
# 它只存在于 GitHub Pages 的 gem 镜像里，本机 `jekyll build` 会因缺 gem 直接崩，
# 于是「站内链接是否 404」这条判据在本地永远无法验证。
#
# 为什么合成单文件：Jekyll 的 `--plugins <dir>` 按 `**/*.rb` 文件名顺序逐个 require，
# 而上游 `hooks.rb` 在类体里直接引用 `Resolver::MARKDOWN_LINK_IN_HTML`；一旦
# `hooks.rb` 先于 `resolver.rb` 被加载就抛 NameError（本机实测）。单文件按
# 依赖顺序线性加载，彻底消除这个顺序陷阱。
#
# 升级方式：`gem fetch jekyll-relative-links && gem unpack …`，按同样顺序拼接。
# 许可证：MIT（Copyright (c) 2019-Present GitHub, Inc.）。
#
# 组成（顺序即依赖顺序）：version → resolver → generator → filter → hooks

require "jekyll"

module JekyllRelativeLinks
  VERSION = "0.9.2"
end

# ---------------------------------------------------------------------------
# resolver.rb
# ---------------------------------------------------------------------------
require "cgi"
require "pathname"

module JekyllRelativeLinks
  # Resolves a relative link to a Markdown file into the URL of the page,
  # static file or document it points at. Shared by the generator, the
  # rellinks filter and the post_render hooks so all three agree.
  module Resolver
    # Matches links to Markdown files in rendered HTML: <a href="*.md">
    # Capture groups:
    #   (1) attributes before href, (2) the .md path,
    #   (3) optional fragment, (4) attributes after href
    MARKDOWN_LINK_IN_HTML = %r!<a\s+([^>]*?\s+)?href="([^"]+\.md)(#[^"]*)?"\s*([^>]*)>!m.freeze

    # Exposes Jekyll's URL filters (e.g. relative_url) outside of Liquid
    class UrlFilter
      include Jekyll::Filters::URLFilters

      def initialize(site)
        @context = Liquid::Context.new({}, {}, { :site => site })
      end
    end

    class << self
      # Returns the URL (including the site's baseurl) that `relative_path`,
      # linked from a file in `url_base`, resolves to, or nil if there's no
      # such page, static file or document.
      def url_for(relative_path, url_base, site)
        path   = path_from_root(CGI.unescape(relative_path), url_base)
        target = targets_by_path(site)[path]
        url_filter(site).relative_url(target.url) if target&.url
      end

      # Rewrites <a href="*.md"> links in rendered HTML, linked from a file in
      # `url_base`, to the URLs of the pages they point at.
      def rewrite_html_links(html, url_base, site)
        html.gsub(MARKDOWN_LINK_IN_HTML) do |match|
          before, relative_path, fragment, after = Regexp.last_match.captures
          next match if absolute_url?(relative_path)

          url = url_for(relative_path, url_base, site)
          next match unless url

          attrs = [before, "href=\"#{url}#{fragment}\"", after].map { |a| a.to_s.strip }
          "<a #{attrs.reject(&:empty?).join(" ")}>"
        end
      end

      def absolute_url?(string)
        return false unless string
        # Protocol-relative URLs (//host/path) point at another host
        return true if string.start_with?("//")

        Addressable::URI.parse(string).absolute?
      rescue Addressable::URI::InvalidURIError
        false
      end

      def path_from_root(relative_path, url_base)
        is_absolute   = relative_path.start_with?("/")
        base          = is_absolute || url_base.empty? ? "." : url_base
        # Don't use File.expand_path: it expands a leading `~` or `~user`
        # and raises for users that don't exist.
        Pathname.new(File.join(base, relative_path.delete_prefix("/"))).cleanpath.to_s
      end

      # Index potential link targets by relative path so each lookup is O(1).
      # The index is built once per site and dropped on every reset and
      # before rendering, so rebuilds (e.g. `jekyll serve`) and pages added by
      # other generators are picked up. If two targets share a path, the
      # first one wins.
      def targets_by_path(site)
        reset unless @site.equal?(site)
        @site = site
        @targets_by_path ||= potential_targets(site).each_with_object({}) do |target, index|
          key = target.relative_path.delete_prefix("/")
          index[key] = target unless index.key?(key)
        end
      end

      def reset
        @site = nil
        @targets_by_path = nil
        @url_filter = nil
      end

      private

      def potential_targets(site)
        site.pages + site.static_files + site.docs_to_write
      end

      def url_filter(site)
        targets_by_path(site)
        @url_filter ||= UrlFilter.new(site)
      end
    end
  end

  Jekyll::Hooks.register(:site, :after_reset) { Resolver.reset }
  Jekyll::Hooks.register(:site, :pre_render) { Resolver.reset }
end

# ---------------------------------------------------------------------------
# generator.rb
# ---------------------------------------------------------------------------
module JekyllRelativeLinks
  class Generator < Jekyll::Generator
    attr_accessor :site, :config

    # Matches link text, including images like ![alt](url) or ![alt]
    # Pattern explanation:
    # - !\[[^\]]*\](?:\([^\)]*\))? matches complete image patterns: ![...](...) or ![...]
    # - (?!\]\() uses negative lookahead to match any char except when followed by ](
    #   This allows nested ] while stopping at the correct closing bracket
    LINK_TEXT_REGEX = %r{((?:!\[[^\]]*\](?:\([^\)]*\))?|(?!\]\().)*?)}.freeze
    FRAGMENT_REGEX = %r!(#.+?|)?!.freeze
    TITLE_REGEX = %r{(\s+"(?:\\"|[^"])*(?<!\\)"|\s+'(?:\\'|[^'])*(?<!\\)')?}.freeze
    FRAG_AND_TITLE_REGEX = %r!#{FRAGMENT_REGEX}#{TITLE_REGEX}!.freeze
    INLINE_LINK_REGEX = %r!\[#{LINK_TEXT_REGEX}\]\(([^)]+?)#{FRAG_AND_TITLE_REGEX}\)!.freeze
    REFERENCE_LINK_REGEX = %r!^\s*?\[#{LINK_TEXT_REGEX}\]: (.+?)#{FRAG_AND_TITLE_REGEX}\s*?$!.freeze
    LINK_REGEX = %r!(#{INLINE_LINK_REGEX}|#{REFERENCE_LINK_REGEX})!.freeze
    CONVERTER_CLASS = Jekyll::Converters::Markdown
    CONFIG_KEY = "relative_links"
    ENABLED_KEY = "enabled"
    COLLECTIONS_KEY = "collections"
    LOG_KEY = "Relative Links:"

    safe true
    priority :lowest

    def initialize(config)
      @config = config
    end

    def generate(site)
      return if disabled?

      @site = site

      documents = site.pages
      documents = site.pages + site.docs_to_write if collections?

      documents.each do |document|
        next unless markdown_extension?(document.extname)
        next if document.is_a?(Jekyll::StaticFile)
        next if excluded?(document)

        replace_relative_links!(document)
      end
    end

    def replace_relative_links!(document)
      url_base = File.dirname(document.relative_path)
      return document if document.content.nil?

      document.content = document.content.dup.gsub(LINK_REGEX) do |original|
        link = link_parts(Regexp.last_match)
        next original unless replaceable_link?(link.path)

        url = Resolver.url_for(link.path, url_base, site)
        next original unless url

        link.path = url
        replacement_text(link)
      end

      replace_relative_links_excerpt!(document)
    rescue ArgumentError => e
      raise e unless e.to_s.start_with?("invalid byte sequence in UTF-8")
    end

    private

    # Stores info on a Markdown Link (avoid rubocop's Metrics/ParameterLists warning)
    Link = Struct.new(:link_type, :text, :path, :fragment, :title)

    def link_parts(matches)
      last_inline = 5
      link_type = matches[2] ? :inline : :reference
      link_text = matches[link_type == :inline ? 2 : last_inline + 1]
      relative_path = matches[link_type == :inline ? 3 : last_inline + 2]
      fragment = matches[link_type == :inline ? 4 : last_inline + 3]
      title = matches[link_type == :inline ? 5 : last_inline + 4]
      Link.new(link_type, link_text, relative_path, fragment, title)
    end

    def markdown_extension?(extension)
      markdown_converter.matches(extension)
    end

    def markdown_converter
      @markdown_converter ||= site.find_converter_instance(CONVERTER_CLASS)
    end

    # @param link [Link] A Link object describing the markdown link to make
    def replacement_text(link)
      link.path << link.fragment if link.fragment

      if link.link_type == :inline
        "[#{link.text}](#{link.path}#{link.title})"
      else
        "\n[#{link.text}]: #{link.path}#{link.title}"
      end
    end

    def fragment?(string)
      string&.start_with?("#")
    end

    def replaceable_link?(string)
      !fragment?(string) && !Resolver.absolute_url?(string)
    end

    def option(key)
      config[CONFIG_KEY] && config[CONFIG_KEY][key]
    end

    def disabled?
      option(ENABLED_KEY) == false
    end

    def collections?
      option(COLLECTIONS_KEY) == true
    end

    def excluded?(document)
      return false unless option("exclude")

      entry_filter = if document.respond_to?(:collection)
                       document.collection.entry_filter
                     else
                       global_entry_filter
                     end

      entry_filter.glob_include?(option("exclude"), document.relative_path).tap do |excluded|
        Jekyll.logger.debug(LOG_KEY, "excluded #{document.relative_path}") if excluded
      end
    end

    def global_entry_filter
      @global_entry_filter ||= Jekyll::EntryFilter.new(site)
    end

    def replace_relative_links_excerpt!(document)
      return unless document.data["excerpt"] && !document.data["excerpt"].is_a?(String)

      document.data["excerpt"] = Jekyll::Excerpt.new(document)
    end
  end
end

# ---------------------------------------------------------------------------
# filter.rb
# ---------------------------------------------------------------------------
module JekyllRelativeLinks
  module Filter
    # This filter processes HTML content that's already been converted by the markdownify
    # filter and updates any relative links to markdown files to point to their HTML equivalents.
    # Usage: {{ content | markdownify | rellinks }}
    def rellinks(html)
      return html if html.nil? || html.empty?
      return html if @context.registers[:site].nil?

      process_links(html, @context.registers[:site])
    end

    def process_links(html, site)
      page = @context.registers[:page]
      url_base = page ? File.dirname(page["path"].to_s) : ""

      Resolver.rewrite_html_links(html, url_base, site)
    end
  end
end

Liquid::Template.register_filter(JekyllRelativeLinks::Filter)

# ---------------------------------------------------------------------------
# hooks.rb
# ---------------------------------------------------------------------------
module JekyllRelativeLinks
  # Register Jekyll hooks to process HTML output after conversion
  Jekyll::Hooks.register :pages, :post_render do |page|
    next unless JekyllRelativeLinks::Hooks.should_process?(page, page.site.config)

    page.output = JekyllRelativeLinks::Hooks.process_html_links(page.output, page, page.site)
  end

  Jekyll::Hooks.register :documents, :post_render do |document|
    next unless JekyllRelativeLinks::Hooks.should_process_document?(document, document.site.config)

    document.output = JekyllRelativeLinks::Hooks.process_html_links(document.output, document,
                                                                    document.site)
  end

  module Hooks
    CONVERTER_CLASS = Jekyll::Converters::Markdown
    CONFIG_KEY = "relative_links"
    ENABLED_KEY = "enabled"
    COLLECTIONS_KEY = "collections"

    MARKDOWN_LINK_IN_HTML = Resolver::MARKDOWN_LINK_IN_HTML

    def self.should_process?(page, config)
      return false if disabled?(config)
      return false unless markdown_extension?(page.extname, page.site)
      return false if excluded?(page, config, page.site)

      true
    end

    def self.should_process_document?(document, config)
      return false if disabled?(config)
      return false unless collections_enabled?(config)
      return false unless markdown_extension?(document.extname, document.site)
      return false if excluded?(document, config, document.site)

      true
    end

    def self.disabled?(config)
      config[CONFIG_KEY] && config[CONFIG_KEY][ENABLED_KEY] == false
    end

    def self.collections_enabled?(config)
      config[CONFIG_KEY] && config[CONFIG_KEY][COLLECTIONS_KEY] == true
    end

    def self.markdown_extension?(extension, site)
      converter = site.find_converter_instance(CONVERTER_CLASS)
      converter.matches(extension)
    end

    def self.excluded?(document, config, site)
      return false unless config[CONFIG_KEY] && config[CONFIG_KEY]["exclude"]

      entry_filter = if document.respond_to?(:collection)
                       document.collection.entry_filter
                     else
                       Jekyll::EntryFilter.new(site)
                     end

      entry_filter.glob_include?(config[CONFIG_KEY]["exclude"], document.relative_path)
    end

    # Rewrites <a href="*.md"> links in the output, e.g. ones added by includes
    def self.process_html_links(html, document, site)
      return html if html.nil? || html.empty?

      Resolver.rewrite_html_links(html, File.dirname(document.relative_path), site)
    end
  end
end
