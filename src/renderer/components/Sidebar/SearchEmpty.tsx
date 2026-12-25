import SearchSyntaxHints from './SearchSyntaxHints'
import type { SearchScope } from '../../../shared/types'
import styles from './SearchResults.module.css'

interface SearchEmptyProps {
  message: string
  variant: SearchScope
}

export default function SearchEmpty({ message, variant }: SearchEmptyProps) {
  return (
    <div className={styles.container}>
      <div className={styles.empty}>{message}</div>
      <SearchSyntaxHints variant={variant} />
    </div>
  )
}
